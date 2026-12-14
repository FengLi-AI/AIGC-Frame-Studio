"""Optional Chinese-to-English prompt translation for English-language workflows."""

import logging
import os
import re

import httpx

from app.model_endpoints import EndpointUpdate


logger = logging.getLogger(__name__)
HAN = re.compile(r"[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\U00020000-\U0002fa1f]")
# An English scene description can still refer to a short, literal sign or title.
DISPLAY_TEXT = re.compile(r'"[^"\n]{1,32}"|“[^”\n]{1,32}”|「[^」\n]{1,32}」|『[^』\n]{1,32}』')
INSTRUCTION = (
    "Translate the user's image-generation prompt into clear, natural English. Preserve all "
    "design requirements, materials, spatial relationships, negations, names, and quoted "
    "display text. Do not invent objects or styles. Return only the translated prompt."
)


def has_english_description(text: str | None) -> bool:
    """Catch missing translation, not a semantic assessment of the design."""
    def keep_description(match):
        return " " if HAN.search(match[0]) else match[0]

    prose = DISPLAY_TEXT.sub(keep_description, text or "")
    return not HAN.search(prose) and bool(re.search(r"[A-Za-z]{2,}", prose))


async def translate_prompt(text: str, *, transport: httpx.AsyncBaseTransport | None = None) -> str:
    model = os.environ.get("AIGC_TRANSLATION_MODEL", "").strip()
    base = os.environ.get("AIGC_TRANSLATION_BASE_URL", "").strip()
    if not (model and base and HAN.search(text)):
        return text
    key = os.environ.get("AIGC_TRANSLATION_API_KEY", "").strip()
    try:
        # Use the same HTTPS / local HTTP address rules as commercial model channels.
        root = httpx.URL(EndpointUpdate.validate_base_url(base))
        path = root.path.rstrip("/") or "/v1"
        url = root.copy_with(path=path + "/chat/completions")
        headers = {"Authorization": f"Bearer {key}"} if key else {}
        async with httpx.AsyncClient(timeout=httpx.Timeout(20, connect=5), transport=transport) as client:
            response = await client.post(url, headers=headers, json={
                "model": model,
                "messages": [
                    {"role": "system", "content": INSTRUCTION},
                    {"role": "user", "content": text},
                ],
            })
            response.raise_for_status()
        choice = response.json()["choices"][0]
        translated = choice["message"]["content"]
        if choice.get("finish_reason") in (None, "stop") and isinstance(translated, str) and translated.strip():
            return translated.strip()
    except (httpx.HTTPError, httpx.InvalidURL, ValueError, KeyError, IndexError, TypeError):
        # Provider error bodies may contain credentials or the user's private design brief.
        pass
    logger.warning("翻译渠道未返回可用的英文提示词。")
    return text
