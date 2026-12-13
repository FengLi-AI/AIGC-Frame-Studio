import asyncio
from email.parser import BytesParser
from email.policy import default
import json

import httpx
from PIL import Image
import pytest

from app.services.commercial_client import CommercialClient, CommercialError, CommercialSubmissionUncertain


def generate(protocol, model, inputs, handler, references=None):
    endpoint = {"base_url": "https://relay.example/v1", "provider_type": protocol,
                "model_name": model, "api_key": "test", "supports_reference_image": True}

    async def run():
        async with CommercialClient(endpoint, httpx.MockTransport(handler)) as client:
            return await client.generate({"prompt": "建筑", **inputs}, references or {})

    return asyncio.run(run())


def image_size(model, ratio, resolution):
    sizes = []

    def handler(request):
        assert request.url.path == "/v1/images/generations"
        sizes.append(json.loads(request.content)["size"])
        return httpx.Response(200, json={"data": [{"url": "https://cdn.example/image"}]})

    generate("openai_images", model, {"resolution": resolution, "aspect_ratio": ratio}, handler)
    assert len(sizes) == 1
    return sizes[0]


@pytest.mark.parametrize("model,ratio,resolution,size", [
    ("gpt-image-2", "1:1", "1K", "1024x1024"),
    ("gpt-image-2", "16:9", "1K", "1024x640"),
    ("gpt-image-2", "9:16", "1K", "640x1024"),
    ("openai/gpt-image-2", "16:9", "2K", "2048x1152"),
    ("gpt-image-2", "16:9", "4K", "3840x2160"),
    ("gpt-image-2", "9:16", "4K", "2160x3840"),
    ("gpt-image-2", "1:1", "4K", "2880x2880"),
    ("gpt-image-1.5", "16:9", "4K", "1536x1024"),
    ("gpt-image-1", "21:9", "1K", "1024x1024"),
    ("openai/gpt-image-1-mini", "3:4", "2K", "1024x1536"),
    ("gpt-image-1", "1:1", "4K", "1024x1024"),
    ("doubao-seedream-3-0-t2i-250415", "16:9", "4K", "2048x1152"),
    ("doubao-seedream-3-0-t2i-250415", "1:16", "1K", "256x1024"),
    ("flux-pro-1.1", "16:9", "4K", "1440x800"),
    ("custom-image", "16:10", "4K", "4096x2560"),
    ("custom-image", "4:3", "1K", "1024x768"),
])
def test_images_resolves_known_limits_and_preserves_custom_channels(model, ratio, resolution, size):
    assert image_size(model, ratio, resolution) == size


@pytest.mark.parametrize("ratio", ["16:9", "9:16", "9999:1"])
def test_gpt2_normalizes_one_k_small_or_extreme_canvases(ratio):
    w, h = map(int, image_size("gpt-image-2", ratio, "1K").split("x"))
    assert 655360 <= w * h <= 8294400 and w % 16 == h % 16 == 0
    assert max(w, h) <= 3 * min(w, h) and max(w, h) <= 1024
    assert (w > h) == (ratio != "9:16")


def test_edit_accepts_resolution_in_multipart(tmp_path):
    reference = tmp_path / "in.png"
    Image.new("RGB", (10, 10)).save(reference)

    def handler(request):
        assert request.url.path == "/v1/images/edits"
        message = BytesParser(policy=default).parsebytes(
            b"Content-Type: " + request.headers["content-type"].encode() + b"\r\n\r\n" + request.content
        )
        fields = {part.get_param("name", header="content-disposition"): part.get_payload(decode=True)
                  for part in message.iter_parts()}
        assert fields["size"] == b"1536x2048" and fields["image"] == reference.read_bytes()
        return httpx.Response(200, json={"data": [{"b64_json": "abcd"}]})

    generate("openai_images", "gpt-image-2", {"aspect_ratio": "3:4", "resolution": "2K"},
             handler, references={"reference_1": reference})


@pytest.mark.parametrize("protocol,model,ratio,tier,expected_ratio,expected_tier", [
    ("gemini_native", "models/gemini-3-pro-image-preview", "16:9", "4K", "16:9", "4K"),
    ("gemini_native", "gemini-2.5-flash-image", "16:10", "4K", "3:2", None),
    ("gemini_native", "gemini-3.1-flash-image-preview", "8:1", "1K", "8:1", "1K"),
    ("openai_chat_image", "google/gemini-2.5-flash-image-preview", "4:3", "2K", "4:3", None),
    ("openai_chat_image", "google/gemini-3-pro-image-preview", "16:10", "2K", "3:2", "2K"),
    ("openai_chat_image", "relay/custom-image", "16:10", "4K", "16:10", "4K"),
    ("gemini_native", "gemini-3-pro-image-preview", "16:10", None, "16:10", None),
])
def test_multimodal_resolution(protocol, model, ratio, tier, expected_ratio, expected_tier):
    def handler(request):
        native = protocol == "gemini_native"
        body = json.loads(request.content)
        config = body["generationConfig"]["imageConfig"] if native else body["image_config"]
        expected = {"aspectRatio" if native else "aspect_ratio": expected_ratio}
        if expected_tier:
            expected["imageSize" if native else "image_size"] = expected_tier
        assert config == expected
        response = ({"candidates": [{"content": {"parts": [{"fileData": {"fileUri": "https://cdn.example/a"}}]}}]}
                    if native else {"choices": [{"message": {"images": [{"url": "https://cdn.example/a"}]}}]})
        return httpx.Response(200, json=response)

    inputs = {"aspect_ratio": ratio}
    if tier:
        inputs["resolution"] = tier
    assert generate(protocol, model, inputs, handler) == ["https://cdn.example/a"]


@pytest.mark.parametrize("status,error", [(400, CommercialError), (503, CommercialSubmissionUncertain)])
def test_resolution_rejection_never_triggers_second_paid_request(status, error):
    calls = []

    def handler(request):
        calls.append(json.loads(request.content))
        return httpx.Response(status)

    with pytest.raises(error):
        generate("openai_images", "custom", {"resolution": "4K"}, handler)
    assert [body["size"] for body in calls] == ["4096x4096"]


def test_size_validation_rejection_can_use_next_tier():
    sizes = []

    def handler(request):
        sizes.append(json.loads(request.content)["size"])
        if len(sizes) == 1:
            return httpx.Response(422, json={"error": {"param": "size", "code": "unsupported_value"}})
        return httpx.Response(200, json={"data": [{"url": "https://cdn.example/a"}]})

    assert generate("openai_images", "custom", {"resolution": "4K", "aspect_ratio": "16:9"},
                    handler) == ["https://cdn.example/a"]
    assert sizes == ["4096x2304", "2048x1152"]


def test_gemini_field_violation_descends_to_1k_then_stops():
    sizes = []

    def handler(request):
        config = json.loads(request.content)["generationConfig"]["imageConfig"]
        assert config["aspectRatio"] == "16:9"
        sizes.append(config["imageSize"])
        return httpx.Response(400, json={"error": {"status": "INVALID_ARGUMENT", "details": [
            {"@type": "type.googleapis.com/google.rpc.BadRequest",
             "fieldViolations": [{"field": "generation_config.image_config.image_size"}]}
        ]}})

    with pytest.raises(CommercialError, match="HTTP 400"):
        generate("gemini_native", "gemini-3-pro-image-preview", {"resolution": "4K", "aspect_ratio": "16:9"}, handler)
    assert sizes == ["4K", "2K", "1K"]


def test_known_model_skips_tiers_that_map_to_same_native_size():
    sizes = []

    def handler(request):
        sizes.append(json.loads(request.content)["size"])
        return httpx.Response(400, json={"error": {"param": "size", "code": "invalid_value"}})

    with pytest.raises(CommercialError, match="HTTP 400"):
        generate("openai_images", "gpt-image-1", {"resolution": "4K", "aspect_ratio": "16:9"}, handler)
    assert sizes == ["1536x1024", "1024x1024"]


def test_relay_unsupported_parameter_can_use_native_default_once():
    configs = []

    def handler(request):
        configs.append(json.loads(request.content)["image_config"])
        return httpx.Response(400, json={"error": {"param": "image_config.image_size", "code": "unsupported_parameter"}})

    with pytest.raises(CommercialError, match="HTTP 400"):
        generate("openai_chat_image", "custom", {"resolution": "4K", "aspect_ratio": "16:10"}, handler)
    assert configs == [{"aspect_ratio": "16:10", "image_size": "4K"}, {"aspect_ratio": "16:10"}]


@pytest.mark.parametrize("status,body", [
    (400, {"error": {"message": "unsupported size"}}),
    (400, {"error": {"param": "prompt", "code": "invalid_value"}}),
    (400, {"error": {"param": "size", "type": "billing_error"}}),
    (400, {"error": {"param": "size", "code": "insufficient_quota"}}),
    (422, {"error": {"param": "size", "code": "content_policy_violation"}}),
    (400, {"error": {"param": "size", "details": 17}}),
    (503, {"error": {"param": "size", "code": "invalid_value"}}),
    (200, {"error": {"param": "size", "code": "invalid_value"}}),
])
def test_nonvalidation_error_is_never_negotiated(status, body):
    calls = []

    def handler(request):
        calls.append(request)
        return httpx.Response(status, json=body)

    with pytest.raises(CommercialError):
        generate("openai_images", "custom", {"resolution": "4K"}, handler)
    assert len(calls) == 1
