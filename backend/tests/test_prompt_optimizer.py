import base64
from io import BytesIO
import json

import httpx
from PIL import Image
import pytest

from app.routers import prompts
from app.services.llm_client import LLMClient


API = "/api/v1"
LLM = API + "/llm/config"
OPT = API + "/prompt-optimizer/config"
RUN = API + "/prompts/optimize"
KEY = "sk-synthetic-optimizer-secret-7890"


def attach_mock(monkeypatch, handler):
    transport = httpx.MockTransport(handler)
    monkeypatch.setattr(prompts, "LLMClient", lambda config: LLMClient(config, transport=transport))


def image_ref(client, project_id, color):
    stream = BytesIO()
    Image.new("RGB", (12, 8), color).save(stream, "PNG")
    data = stream.getvalue()
    response = client.post(API + "/assets/upload", data={"project_id": project_id, "kind": "upload"},
                           files={"file": ("ref.png", data, "image/png")})
    assert response.is_success, response.text
    return response.json()["data"]["id"], data


def test_llm_defaults_permissions_and_atomic_secret_edits(client, app):
    cfg = client.get(LLM).json()["data"]
    assert (cfg["provider_type"], cfg["model_name"], cfg["timeout_seconds"]) == ("openai_chat", "deepseek-flash", 45)
    assert cfg["supports_vision"] and not cfg["is_configured"]
    assert client.post(API + "/llm/test").json()["error"]["code"] == "LLM_NOT_CONFIGURED"
    for url, method, body in ((LLM, "PUT", {"api_key": KEY}), (OPT, "PUT", {"system_prompt": "试跑"}),
                              (API + "/llm/test", "POST", {}), (RUN, "POST", {"prompt": "海报", "override_system_prompt": "预览"})):
        response = client.request(method, url, json=body, headers={"X-Actor-Role": "director"})
        assert response.status_code == 403 and response.json()["error"]["code"] == "FORBIDDEN_ROLE"
    saved = client.put(LLM, json={"api_key": KEY, "model_name": "design-vision"}).json()["data"]
    assert saved["is_configured"] and saved["api_key"].endswith("7890") and KEY not in str(saved)
    for change in ({"api_key": ""}, {"timeout_seconds": 30}, {"api_key": saved["api_key"]}):
        assert client.put(LLM, json=change).json()["data"]["api_key"] == saved["api_key"]
    assert client.put(LLM, json={"base_url": "https://another.example/v1"}).status_code == 422
    assert client.put(LLM, json={"timeout_seconds": 10**40}).status_code == 422
    assert client.put(LLM, json={"base_url": "https://key@relay.example/v1", "api_key": "replacement"}).status_code == 422
    app.state.db.initialize()
    assert client.get(LLM).json()["data"]["model_name"] == "design-vision"
    with app.state.db.read() as conn:
        assert conn.execute("SELECT api_key FROM llm_config").fetchone()[0] == KEY


@pytest.mark.parametrize("prompt,direction,expected,absent", [
    (" 单色透明底导览 Icon，无文字。  ", "auto", "Alpha", "文字的层级"),
    ("木饰面展厅，只用自然天光", "auto", "自然光方向", "重点照明"),
    ("品牌海报满版图形，不加字", "graphic", "满版构图", "保留清楚的负空间"),
    ("沿用白模结构和透视", "spatial", "构件轮廓", "轨道射灯"),
])
def test_local_fallback_preserves_original_and_design_constraints(client, prompt, direction, expected, absent):
    response = client.post(RUN, json={"prompt": prompt, "direction": direction}, headers={"X-Actor-Role": "member"})
    assert response.is_success, response.text
    result = response.json()["data"]
    assert result["original_prompt"] == prompt and prompt.strip() in result["optimized_prompt"]
    assert expected in result["optimized_prompt"] and absent not in result["optimized_prompt"]
    assert result["used_model"] == "local_rule_fallback"
    assert result["applied_direction"] == ("spatial" if ("展厅" in prompt or "白模" in prompt) else "graphic")


def test_fallback_target_engine_and_missing_reference(client):
    prompt = "海报写「满堂彩」"
    result = client.post(RUN, json={"prompt": prompt, "target_engine": "comfy_en"}).json()["data"]
    assert prompt in result["optimized_prompt"] and "grid" in result["optimized_prompt"]
    response = client.post(RUN, json={"prompt": prompt, "reference_asset_ids": ["missing"]})
    assert response.status_code == 404


@pytest.mark.parametrize("protocol", ["openai_chat", "gemini_native"])
def test_remote_multimodal_role_preview_persistence_and_reset(client, app, project_id, monkeypatch, protocol):
    first, first_bytes = image_ref(client, project_id, "red")
    second, second_bytes = image_ref(client, project_id, "blue")
    expected = [first_bytes, second_bytes]
    requests = []
    native = protocol == "gemini_native"

    def handler(request):
        body = json.loads(request.content)
        assert not request.url.query
        if native:
            assert request.url.path == "/relay/models/vision:generateContent" and request.headers["x-goog-api-key"] == KEY
            system = body["systemInstruction"]["parts"][0]["text"]
            parts = body["contents"][0]["parts"]
            if len(parts) > 1:
                assert body["generationConfig"]["temperature"] == 0
                assert [base64.b64decode(p["inlineData"]["data"]) for p in parts[1:]] == expected
                assert all(p["inlineData"]["mimeType"] == "image/png" for p in parts[1:])
                assert "用英文输出" in parts[0]["text"]
            result = {"candidates": [{"finishReason": "STOP", "content": {"parts": [
                {"thought": True, "text": "不可展示"}, {"text": "优化后的图片描述"},
            ]}}]}
        else:
            assert request.url.path == "/relay/chat/completions" and request.headers["authorization"] == "Bearer " + KEY
            assert body["model"] == "vision"
            system = body["messages"][0]["content"]
            content = body["messages"][1]["content"]
            if isinstance(content, list):
                assert body["temperature"] == 0
                assert "用英文输出" in content[0]["text"]
                urls = [p["image_url"]["url"] for p in content[1:]]
                assert all(x.startswith("data:image/png;base64,") for x in urls)
                assert [base64.b64decode(x.split(",", 1)[1]) for x in urls] == expected
            result = {"choices": [{"finish_reason": "stop", "message": {"content": "优化后的图片描述"}}]}
        requests.append(system)
        return httpx.Response(200, json=result)

    attach_mock(monkeypatch, handler)
    cfg = client.put(LLM, json={"provider_type": protocol, "api_key": KEY, "base_url": "https://llm.example/relay",
                               "model_name": "vision", "supports_vision": True})
    assert cfg.is_success, cfg.text
    assert client.put(OPT, json={"system_prompt": "公司设计约束", "temperature": 0}).is_success
    app.state.db.initialize()
    normal = {"prompt": "展厅入口", "direction": "spatial", "target_engine": "comfy_en",
              "reference_asset_ids": [first, second]}
    assert client.post(RUN, json=normal, headers={"X-Actor-Role": "member"}).json()["data"] == {
        "original_prompt": "展厅入口", "optimized_prompt": "优化后的图片描述", "used_model": "vision", "applied_direction": "spatial",
    }
    assert client.post(RUN, json={**normal, "override_system_prompt": "仅本次试跑"}).is_success
    assert client.get(OPT).json()["data"]["system_prompt"] == "公司设计约束"
    probe = client.post(API + "/llm/test").json()["data"]
    assert probe["connected"] and probe["latency_ms"] >= 0 and probe["model_name"] == "vision"
    assert requests[:2] == ["公司设计约束", "仅本次试跑"]
    reset = client.put(OPT, json={"reset_default": True}).json()["data"]
    assert reset["system_prompt"] == reset["default_system_prompt"] and reset["temperature"] == 0.4


def test_text_only_model_refusal_and_upstream_failure_are_explicit(client, project_id, monkeypatch):
    seen = []

    def reject(request):
        seen.append(request)
        return httpx.Response(401, json={"detail": KEY})

    attach_mock(monkeypatch, reject)
    client.put(LLM, json={"api_key": KEY, "supports_vision": False})
    ref, _ = image_ref(client, project_id, "green")
    response = client.post(RUN, json={"prompt": "展厅", "reference_asset_ids": [ref]})
    assert response.status_code == 422 and not seen
    failure = client.post(RUN, json={"prompt": "展厅"})
    assert failure.status_code == 502 and KEY not in failure.text and len(seen) == 1


@pytest.mark.parametrize("protocol,response", [
    ("openai_chat", {"choices": [{"finish_reason": "length", "message": {"content": "半句话"}}]}),
    ("gemini_native", {"candidates": [{"content": {"parts": [{"thought": True, "text": "内部内容"}]}}]}),
])
def test_incomplete_model_outputs_do_not_become_prompts(client, monkeypatch, protocol, response):
    attach_mock(monkeypatch, lambda request: httpx.Response(200, json=response))
    client.put(LLM, json={"provider_type": protocol, "api_key": KEY})
    rejected = client.post(RUN, json={"prompt": "海报"})
    assert rejected.status_code == 502
    assert rejected.json()["error"]["code"] == "LLM_INVALID_RESPONSE"
    assert "半句话" not in rejected.text and "内部内容" not in rejected.text


@pytest.mark.parametrize(("prompt", "direction", "detail"), [
    ("人文走廊文化墙，两侧有校史老照片", "spatial", "保持通道通畅"),
    ("展厅入口活动海报，左边留白，不要文字", "graphic", "主体轮廓"),
    ("帮我把展台局部改成白橡木，其他不动", "spatial", "保留机位"),
    ("儿童展厅的语音导览图标，透明背景", "graphic", "缩小后"),
])
def test_chinese_briefs_preserve_intent_without_external_llm(client, prompt, direction, detail):
    response = client.post(RUN, json={"prompt": prompt, "direction": "auto", "target_engine": "commercial_zh"})
    assert response.is_success, response.text
    result = response.json()["data"]
    assert result["applied_direction"] == direction
    assert result["original_prompt"] == prompt
    assert detail in result["optimized_prompt"] and prompt in result["optimized_prompt"]
    assert result["used_model"] == "local_rule_fallback"
