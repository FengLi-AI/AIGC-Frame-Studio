import asyncio
import base64
from io import BytesIO
import json

import httpx
from PIL import Image
import pytest

from app.db import Database
from app.services import vault_classifier
from app.services.llm_client import LLMClient


@pytest.fixture
def db(tmp_path):
    database = Database(tmp_path / "vault.db")
    database.initialize()
    return database


def configure(db, protocol="openai_chat", *, vision=True):
    with db.write() as conn:
        conn.execute("""UPDATE llm_config SET base_url='https://vision.example/v1', model_name='test-vision',
                        api_key='local-fixture', provider_type=?, supports_vision=? WHERE id=1""", (protocol, vision))


@pytest.mark.parametrize("protocol", ["openai_chat", "gemini_native"])
def test_classifies_with_downscaled_image_prompt_workflow_and_taxonomy(db, tmp_path, monkeypatch, protocol):
    path = tmp_path / "cover.png"
    Image.new("RGBA", (2400, 1200), (255, 0, 0, 0)).save(path)
    original = path.read_bytes()
    expected = {"direction": "spatial", "sub_category": "材质灯光参考", "tags": ["原木极简", "人文展厅", "4000K暖光"]}
    configure(db, protocol)
    requests = []

    def handle(request):
        body = json.loads(request.content)
        if protocol == "openai_chat":
            system, user = body["messages"]
            brief, data = user["content"]
            system_text = system["content"]
            mime, encoded = data["image_url"]["url"].split(",")
            assert mime == "data:image/jpeg;base64"
            result = {"choices": [{"message": {"content": json.dumps(expected)}}]}
        else:
            system_text = body["systemInstruction"]["parts"][0]["text"]
            brief, data = body["contents"][0]["parts"]
            assert data["inlineData"]["mimeType"] == "image/jpeg"
            encoded = data["inlineData"]["data"]
            result = {"candidates": [{"content": {"parts": [{"text": json.dumps(expected)}]}}]}
        with Image.open(BytesIO(base64.b64decode(encoded))) as preview:
            assert preview.size == (1024, 512)
            assert min(preview.getpixel((0, 0))) > 250  # transparent regions composited on white
        assert json.loads(brief["text"]) == {"prompt": "展厅入口暖光", "template_id": "white_model_render"}
        assert all(word in system_text for words in vault_classifier.CATEGORIES.values() for word in words)
        requests.append(request.url.path)
        return httpx.Response(200, json=result)

    transport = httpx.MockTransport(handle)
    monkeypatch.setattr(vault_classifier, "LLMClient", lambda config: LLMClient(config, transport=transport))
    result = asyncio.run(vault_classifier.classify(db, path, "展厅入口暖光", "white_model_render"))
    assert result == {**expected, "ai_classified": True}
    assert len(requests) == 1 and original == path.read_bytes()


@pytest.mark.parametrize("prompt,template,expected", [
    ("原木极简展厅", None, "展厅空间"),
    ("展示线稿", None, "白模参考"),
    ("春季商场美陈", None, "商业美陈"),
    ("立牌与展台", None, "造型与展台"),
    ("材质照明", None, "材质灯光参考"),
    ("黑白主视觉海报", "free_create", "海报与主视觉"),
    ("", "graphic_asset_icon", "图标与素材"),
    ("展馆导视系统的标牌", None, "导视与物料"),
    ("品牌画册版式", None, "排版与版式"),
    ("渐变背景纹理", None, "纹理与底图"),
    (None, None, "图标与素材"),
])
def test_offline_rules_stay_within_taxonomy_without_reading_picture(db, tmp_path, monkeypatch, prompt, template, expected):
    monkeypatch.setattr(vault_classifier, "LLMClient", lambda *_: pytest.fail("unexpected LLM call"))
    monkeypatch.setattr(vault_classifier, "_preview", lambda *_: pytest.fail("unexpected image decoding"))
    result = asyncio.run(vault_classifier.classify(db, tmp_path / "unused", prompt, template))
    assert result["sub_category"] == expected and result["ai_classified"] is False
    assert expected in vault_classifier.CATEGORIES[result["direction"]]
    assert 3 <= len(result["tags"]) == len(set(result["tags"])) <= 5


def test_configured_text_only_model_never_receives_image(db, tmp_path, monkeypatch):
    configure(db, vision=False)
    monkeypatch.setattr(vault_classifier, "LLMClient", lambda *_: pytest.fail("unexpected LLM call"))
    result = asyncio.run(vault_classifier.classify(db, tmp_path / "unused", "渐变底图"))
    assert result["sub_category"] == "纹理与底图" and not result["ai_classified"]


@pytest.mark.parametrize("bad", [
    "invalid JSON",
    {"direction": "graphic", "sub_category": "材质灯光参考", "tags": ["材质", "漫反射", "暖光"]},
    {"direction": "graphic", "sub_category": "版式", "tags": ["复古", "铅字", "灰调"]},
    {"direction": "graphic", "sub_category": "排版与版式", "tags": ["复古", "铅字"]},
    {"direction": "graphic", "sub_category": "排版与版式", "tags": ["复古", "铅字", "复古"]},
    {"direction": "graphic", "sub_category": "排版与版式", "tags": ["classic", "grid", "black"]},
    {"direction": "graphic", "sub_category": "排版与版式", "tags": ["复古", "铅字", "灰调"], "extra": 1},
    RuntimeError("provider offline"),
])
def test_invalid_classification_or_upstream_failure_falls_back(db, tmp_path, monkeypatch, bad):
    configure(db)
    path = tmp_path / "image.jpg"
    Image.new("RGB", (20, 8)).save(path)
    async def answer(self, *args, **kwargs):
        if isinstance(bad, Exception):
            raise bad
        return bad if isinstance(bad, str) else json.dumps(bad)
    monkeypatch.setattr(LLMClient, "complete", answer)
    result = asyncio.run(vault_classifier.classify(db, path, "灰调照明"))
    assert not result["ai_classified"] and result["sub_category"] == "材质灯光参考"


def test_stalled_vision_request_is_cancelled_and_intake_gets_local_result(db, tmp_path, monkeypatch):
    configure(db)
    path = tmp_path / "image.png"
    Image.new("RGB", (10, 10)).save(path)
    cancelled = []

    async def stall(*args, **kwargs):
        try:
            await asyncio.Event().wait()
        finally:
            cancelled.append(True)

    monkeypatch.setattr(vault_classifier, "CLASSIFY_TIMEOUT", 0.2)
    monkeypatch.setattr(LLMClient, "complete", stall)
    result = asyncio.run(asyncio.wait_for(vault_classifier.classify(db, path, "极简标牌"), timeout=2))
    assert cancelled and not result["ai_classified"] and result["sub_category"] == "导视与物料"
