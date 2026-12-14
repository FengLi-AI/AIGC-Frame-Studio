import asyncio
import json

import httpx
import pytest

from app.services.prompt_translation import has_english_description, translate_prompt


TEXT = "保持展厅尺寸与材质，增加自然光，保留标牌上的「入口」。"


@pytest.mark.parametrize("text, expected", [
    (None, False), ("", False), ("3:4", False), ("书店长桌上放着旧书", False),
    ("3:4 poster，桌面留白", False), ("“换”", False),
    ("Vintage books on a wooden table", True),
    ("Book spines in the shape of the character “换”.", True),
    ('An entrance with a sign reading "入口".', True),
    ("Quiet shelf, sign reading 「开卷」", True),
])
def test_wf1_visual_description_check(text, expected):
    assert has_english_description(text) is expected


@pytest.fixture(autouse=True)
def isolate_env(monkeypatch):
    for name in ("BASE_URL", "MODEL", "API_KEY"):
        monkeypatch.delenv("AIGC_TRANSLATION_" + name, raising=False)


def configure(monkeypatch):
    monkeypatch.setenv("AIGC_TRANSLATION_BASE_URL", "https://translate.example/v1/")
    monkeypatch.setenv("AIGC_TRANSLATION_MODEL", "translator")
    monkeypatch.setenv("AIGC_TRANSLATION_API_KEY", "test-only-key")


def test_unconfigured_or_english_prompt_does_not_contact_provider(monkeypatch):
    transport = httpx.MockTransport(lambda _: pytest.fail("unexpected translation request"))
    assert asyncio.run(translate_prompt(TEXT, transport=transport)) == TEXT
    configure(monkeypatch)
    assert asyncio.run(translate_prompt("A sunlit atrium", transport=transport)) == "A sunlit atrium"


def test_translates_only_user_text(monkeypatch):
    configure(monkeypatch)
    translated = "Preserve the hall dimensions and materials. Add daylight and keep the sign reading 入口."

    def provider(request):
        assert str(request.url) == "https://translate.example/v1/chat/completions"
        assert request.headers["authorization"] == "Bearer test-only-key"
        body = json.loads(request.content)
        assert body["model"] == "translator"
        assert body["messages"][1] == {"role": "user", "content": TEXT}
        return httpx.Response(200, json={"choices": [{"message": {"content": translated}, "finish_reason": "stop"}]})

    assert asyncio.run(translate_prompt(TEXT, transport=httpx.MockTransport(provider))) == translated


@pytest.mark.parametrize("case", ["timeout", "unauthorized", "invalid-json", "empty", "truncated"])
def test_translation_falls_back_with_no_sensitive_log(monkeypatch, caplog, case):
    configure(monkeypatch)

    def provider(request):
        if case == "timeout":
            raise httpx.ReadTimeout("details")
        if case == "unauthorized":
            return httpx.Response(401, text="test-only-key")
        if case == "invalid-json":
            return httpx.Response(200, text="text")
        message = {"content": "partial" if case == "truncated" else ""}
        return httpx.Response(200, json={"choices": [{"message": message, "finish_reason": "length"}]})

    assert asyncio.run(translate_prompt(TEXT, transport=httpx.MockTransport(provider))) == TEXT
    assert TEXT not in caplog.text and "test-only-key" not in caplog.text
