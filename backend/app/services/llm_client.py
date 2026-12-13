"""Text and reference-image requests for OpenAI Chat and native Gemini channels."""

import asyncio
import base64
from dataclasses import dataclass
from urllib.parse import quote

import httpx

from app.common import ApiError


@dataclass(frozen=True)
class ReferenceImage:
    mime_type: str
    data: bytes

    def encoded(self) -> str:
        return base64.b64encode(self.data).decode("ascii")


class LLMClient:
    def __init__(self, config: dict, *, transport: httpx.AsyncBaseTransport | None = None):
        self.config = config
        self.transport = transport

    async def complete(
        self, system: str, text: str, *, images: tuple[ReferenceImage, ...] = (), temperature: float | None = None,
    ) -> str:
        config = self.config
        if not (config["base_url"] and config["model_name"] and config["api_key"]):
            raise ApiError(400, "LLM_NOT_CONFIGURED", "请先在后台填写对话模型的地址、模型名和 API Key。")
        if images and not config["supports_vision"]:
            raise ApiError(422, "LLM_VISION_UNSUPPORTED", "当前渠道不支持参考图，请切换视觉模型或移除参考图。")
        gemini = config["provider_type"] == "gemini_native"
        root = httpx.URL(config["base_url"])
        if gemini:
            # Accept both a plain model ID and Google's models/<model> identifier.
            model = quote(config["model_name"].removeprefix("models/"), safe="")
            prefix = root.path.rstrip("/") or "/v1beta"
            url = str(root.copy_with(path=prefix + "/models/")) + model + ":generateContent"
            headers = {"x-goog-api-key": config["api_key"]}
            parts = [{"text": text}, *[
                {"inlineData": {"mimeType": image.mime_type, "data": image.encoded()}} for image in images
            ]]
            body = {"systemInstruction": {"parts": [{"text": system}]}, "contents": [{"role": "user", "parts": parts}]}
            if temperature is not None:
                body["generationConfig"] = {"temperature": temperature}
        else:
            prefix = root.path.rstrip("/") or "/v1"
            url = root.copy_with(path=prefix + "/chat/completions")
            headers = {"Authorization": "Bearer " + config["api_key"]}
            content = text
            if images:
                content = [{"type": "text", "text": text}, *[
                    {"type": "image_url", "image_url": {"url": f"data:{image.mime_type};base64,{image.encoded()}"}}
                    for image in images
                ]]
            body = {"model": config["model_name"], "messages": [
                {"role": "system", "content": system}, {"role": "user", "content": content},
            ]}
            if temperature is not None:
                body["temperature"] = temperature

        # Never forward a key across redirects or log a provider's response body.
        try:
            async with httpx.AsyncClient(timeout=config["timeout_seconds"], transport=self.transport) as client:
                response = await asyncio.wait_for(
                    client.post(url, headers=headers, json=body), timeout=config["timeout_seconds"],
                )
        except (asyncio.TimeoutError, httpx.TimeoutException) as exc:
            raise ApiError(502, "LLM_TIMEOUT", "对话模型响应超时，请稍后重试或调整超时设置。") from exc
        except (httpx.RequestError, httpx.InvalidURL, UnicodeError) as exc:
            raise ApiError(502, "LLM_CONNECTION_FAILED", "无法连接对话模型，请检查地址、网络和超时设置。") from exc
        if not response.is_success:
            raise ApiError(502, "LLM_REQUEST_FAILED", f"对话模型返回 HTTP {response.status_code}，请核对渠道配置。")
        try:
            payload = response.json()
            if gemini:
                candidate = payload["candidates"][0]
                if candidate.get("finishReason") not in (None, "STOP"):
                    raise ValueError("incomplete response")
                parts = candidate["content"]["parts"]
                result = "".join(part["text"] for part in parts if "text" in part and not part.get("thought"))
            else:
                choice = payload["choices"][0]
                if choice.get("finish_reason") not in (None, "stop"):
                    raise ValueError("incomplete response")
                result = choice["message"]["content"]
                if isinstance(result, list):
                    result = "".join(part["text"] for part in result if part.get("type") == "text")
            if not isinstance(result, str) or not result.strip():
                raise ValueError("no text")
        except (ValueError, TypeError, AttributeError, IndexError, KeyError) as exc:
            raise ApiError(502, "LLM_INVALID_RESPONSE", "对话模型未返回完整的文本，请检查模型或稍后重试。") from exc
        return result.strip()
