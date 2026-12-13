"""Synchronous-result image protocols exposed by commercial model channels."""

from __future__ import annotations

import asyncio
import base64
import binascii
from contextlib import ExitStack
from io import BytesIO
from ipaddress import ip_address
from math import ceil, gcd, log
from pathlib import Path
import re
import socket
from tempfile import NamedTemporaryFile
from urllib.parse import quote, urlsplit

import httpx
from PIL import Image, ImageChops

from app.model_endpoints import EndpointUpdate
from app.services.image_sizes import RESOLUTION_EDGES, requested_size


class CommercialError(RuntimeError):
    """A diagnostic safe to display in the local task record."""


class CommercialSubmissionUncertain(CommercialError):
    """The upstream may have processed the paid request."""


class _SizeRejection(CommercialError):
    def __init__(self, message, unsupported_field):
        super().__init__(message)
        self.unsupported_field = unsupported_field


PROTOCOLS = {"openai_images", "openai_chat_image", "gemini_native"}
MAX_IMAGE_BYTES = 64 * 1024 * 1024
DATA_HEADER = re.compile(r"data:image/(?:png|jpe?g|webp|gif|avif|bmp|tiff);base64,", re.I)
MARKDOWN_IMAGE = re.compile(r"!\[[^\]]*\]\(\s*<?(https?://[^\s)>]+|data:image/[^\s)>]+)>?(?:\s+[\"'][^\"']*[\"'])?\s*\)", re.I)
REFERENCE_NAMES = {"base_image": "待处理原图", "style_image": "风格参考图"}


def _size_rejection(response, protocol, diagnostic):
    """Only recognize a structured validation rejection of the output size."""
    try:
        data = response.json()
    except ValueError:
        return None
    error = data.get("error") if isinstance(data, dict) else None
    if not isinstance(error, dict):
        return None
    if error.get("status") not in (None, "INVALID_ARGUMENT"):
        return None
    if error.get("type") not in (None, "invalid_request_error", "validation_error", "invalid_argument"):
        return None
    code = error.get("code")
    if code not in (None, 400, 422, "invalid_argument", "invalid_request_error", "validation_error",
                    "invalid_parameter", "invalid_parameter_value", "invalid_value", "unsupported_value",
                    "invalid_size", "invalid_image_size", "unsupported_size", "unsupported_parameter"):
        return None
    fields = [error["param"]] if error.get("param") else []
    details = error.get("details", [])
    if not isinstance(details, list):
        return None
    for detail in details:
        if isinstance(detail, dict) and detail.get("@type") == "type.googleapis.com/google.rpc.BadRequest":
            violations = detail.get("fieldViolations")
            if not isinstance(violations, list):
                return None
            fields.extend(item.get("field") if isinstance(item, dict) else None
                          for item in violations)
    valid = {"size"} if protocol == "openai_images" else {
        "imagesize", "imageconfig.imagesize", "generationconfig.imageconfig.imagesize"
    }
    if not fields or not all(isinstance(field, str) and field.lower().replace("_", "") in valid for field in fields):
        return None
    return _SizeRejection(diagnostic, code == "unsupported_parameter")


def single_text_image_only(protocol, base_url, model_name):
    host = urlsplit(str(base_url)).hostname or ""
    return protocol == "openai_images" and host.endswith(".volces.com") and "seedream-3-0-t2i" in model_name


def _reference_images(refs):
    # The original image must remain first for masked edits. Afterwards preserve
    # the attachment order, including every v2 reference beyond a single style.
    names = (["base_image"] if "base_image" in refs else []) + [
        key for key in refs if key not in ("base_image", "mask_image")
    ]
    for key in names:
        if key in REFERENCE_NAMES:
            yield REFERENCE_NAMES[key], refs[key]
        elif re.fullmatch(r"reference_[1-9][0-9]*", key):
            yield "参考图 " + key.removeprefix("reference_"), refs[key]
        else:
            raise CommercialError("渠道无法识别输入图片的用途。")


def _source(value):
    if isinstance(value, str):
        value = value.strip()
        if DATA_HEADER.match(value) or value.lower().startswith(("https://", "http://")):
            return value
    return None


def _image_item(item):
    if isinstance(item, str):
        return _source(item)
    if not isinstance(item, dict):
        return None
    if isinstance(item.get("b64_json"), str) and item["b64_json"]:
        return "data:image/png;base64," + item["b64_json"]
    url = item.get("image_url", item.get("url"))
    return _source(url.get("url") if isinstance(url, dict) else url)


def _chat_text(text):
    if not isinstance(text, str):
        return []
    links = MARKDOWN_IMAGE.findall(text)
    if links:
        return links
    bare = _source(text)
    return [bare] if bare and not any(c.isspace() for c in bare) else []


def _chat_sources(payload):
    sources = []
    for choice in payload.get("choices") or []:
        message = choice.get("message") or {}
        for item in message.get("images") or []:
            if image := _image_item(item):
                sources.append(image)
        content = message.get("content")
        if isinstance(content, str):
            sources.extend(_chat_text(content))
        elif isinstance(content, list):
            for part in content:
                if image := _image_item(part):
                    sources.append(image)
                elif isinstance(part, dict):
                    sources.extend(_chat_text(part.get("text")))
    # Some relays put the same image in both images and Markdown content.
    return list(dict.fromkeys(sources))


def _gemini_sources(payload):
    sources = []
    for candidate in payload.get("candidates") or []:
        for part in (candidate.get("content") or {}).get("parts", []):
            if part.get("thought"):
                continue
            inline = part.get("inlineData") or part.get("inline_data") or {}
            if inline.get("data"):
                mime = inline.get("mimeType") or inline.get("mime_type") or ""
                if mime.lower().startswith("image/"):
                    sources.append(f"data:{mime};base64," + inline["data"])
            else:
                file = part.get("fileData") or part.get("file_data") or {}
                if image := _source(file.get("fileUri") or file.get("file_uri")):
                    sources.append(image)
    return sources


def _prompt(inputs):
    lines = [str(inputs["prompt"]).strip()] if inputs.get("prompt") else []
    if inputs.get("strength") is not None and inputs.get("base_image_asset_id"):
        lines.append("保留白模的空间结构，将原图渲染为带材质和灯光的效果图。")
    for key, label in (("style", "风格"), ("background", "背景"), ("strength", "结构还原度（0 至 1）")):
        if inputs.get(key) is not None:
            lines.append(f"{label}：{inputs[key]}")
    if inputs.get("mode") == "global":
        lines.append("全局高清优化，提升材质细节与清晰度。")
    if inputs.get("mode") == "inpaint":
        lines.append("只重绘遮罩选区，保留选区外内容。")
    if not lines and inputs.get("base_image_asset_id"):
        lines.append("根据输入的原图生成图像。")
    if not lines:
        raise CommercialError("请填写画面描述或模板风格。")
    return "\n".join(lines)


def _dimensions(ratio, model):
    match = re.fullmatch(r"([1-9]\d{0,3}):([1-9]\d{0,3})", ratio)
    if not match:
        raise CommercialError("图片比例应采用 16:9 等格式。")
    w, h = map(int, match.groups())
    common = gcd(w, h)
    w, h = w // common, h // common
    if w == h:
        return "1024x1024"
    if max(w, h) > 3 * min(w, h):
        raise CommercialError("此 Images 渠道支持 1:3 至 3:1 之间的图片比例。")
    if model.startswith("gpt-image-1") and (w, h) not in ((3, 2), (2, 3)):
        raise CommercialError("所选 GPT Image 1 系列模型支持 1:1、3:2、2:3，请调整比例或切换模型。")
    # Integer scale keeps the exact aspect ratio and both sides divisible by 16.
    if (w, h) == (3, 4):
        return "960x1280"
    scale = 16 * (1536 // (16 * max(w, h)))
    if not scale:
        raise CommercialError("该比例无法转换为模型可用的像素尺寸。")
    return f"{w * scale}x{h * scale}"


GEMINI_RATIOS = [(1, 1), (2, 3), (3, 2), (3, 4), (4, 3), (4, 5),
                 (5, 4), (9, 16), (16, 9), (21, 9)]


def _closest_aspect(ratio, options):
    width, height = map(int, ratio.split(":"))
    target = log(width / height)
    return min(options, key=lambda pair: abs(target - log(pair[0] / pair[1])))


def _gpt2_size(width, height):
    # For each native 16-pixel long edge, round the short edge to preserve
    # composition. Among valid canvases choose the nearest requested long edge.
    target = max(width, height)
    aspect = min(3, target / min(width, height))
    edge_limit = min(target, 3840)
    for long_edge in range(edge_limit, 0, -16):
        short_edge = max(16, 16 * round(long_edge / (aspect * 16)))
        if long_edge <= 3 * short_edge and 655360 <= long_edge * short_edge <= 8294400:
            break
    else:
        # A 1K wide/portrait canvas can fall below the minimum pixel count.
        # Keep the selected long edge and widen the short edge just enough.
        long_edge = edge_limit
        short_edge = 16 * ceil(max(long_edge / aspect, 655360 / long_edge) / 16)
    return (long_edge, short_edge) if width >= height else (short_edge, long_edge)


def _resolution_size(ratio, resolution, model):
    width, height = requested_size(ratio, resolution)
    if re.fullmatch(r"gpt-image-2(?:[.-].+)?", model):
        width, height = _gpt2_size(width, height)
    elif re.fullmatch(r"gpt-image-1(?:[.-].+)?", model):
        sizes = [(1024, 1024), (1536, 1024), (1024, 1536)]
        width, height = _closest_aspect(ratio, [size for size in sizes if max(size) <= max(width, height)])
    elif "seedream-3-0-t2i" in model:
        # The 3.0 preset requires absolute dimensions and at least 512² pixels.
        aspect = min(16, max(width, height) / min(width, height))
        long_edge = min(2048, max(width, height))
        short_edge = max(round(long_edge / aspect), ceil(512**2 / long_edge))
        width, height = (long_edge, short_edge) if width >= height else (short_edge, long_edge)
    elif model in ("flux-pro-1.1", "flux-1.1-pro"):
        scale = min(1, 1440 / max(width, height))
        width, height = (max(256, 32 * round(side * scale / 32)) for side in (width, height))
    return f"{width}x{height}"


def _multimodal_config(ratio, resolution, model, native):
    aspect_key, size_key = ("aspectRatio", "imageSize") if native else ("aspect_ratio", "image_size")
    if not resolution:
        return {aspect_key: ratio} if ratio else {}
    fixed_size = model.startswith("gemini-2.5-flash-image") or model in ("nano-banana", "nano_banana")
    if fixed_size or (model.startswith("gemini-") and ("image" in model or "nano-banana" in model)):
        ratios = GEMINI_RATIOS
        if model.startswith(("gemini-3.1-flash-image", "gemini-nano-banana-2.1", "gemini-nano-banana-3")):
            ratios = ratios + [(1, 4), (4, 1), (1, 8), (8, 1)]
        width, height = _closest_aspect(ratio, ratios)
        ratio = f"{width}:{height}"
    config = {aspect_key: ratio}
    if not fixed_size:
        config[size_key] = resolution
    return config


def _mime(path):
    with Image.open(path) as image:
        mime = Image.MIME.get(image.format or "")
    if not mime:
        raise CommercialError("参考图格式不可识别。")
    return mime


def _openai_mask(path: Path, base: Path) -> bytes:
    # The editor exports opaque black = keep, white = edit. OpenAI edits use
    # fully transparent alpha = edit. Preserve the original stored PNG.
    with Image.open(base) as original, Image.open(path) as image:
        if image.format != "PNG" or image.size != original.size:
            raise CommercialError("局部重绘需要与原图尺寸相同的 PNG 遮罩。")
        rgba = image.convert("RGBA")
        alpha = rgba.getchannel("A")
        if alpha.getextrema()[0] == 255:
            alpha = ImageChops.invert(image.convert("L"))
        rgba.putalpha(alpha)
        buf = BytesIO()
        rgba.save(buf, format="PNG")
        return buf.getvalue()


def _origin(url):
    return url.scheme, url.host, url.port


async def _public_ip(host, port):
    """Pin DNS for untrusted image URLs, keeping the original TLS name."""
    try:
        addr = ip_address(host)
        addresses = [addr]
    except ValueError:
        addresses = [ip_address(row[4][0]) for row in await asyncio.get_running_loop().getaddrinfo(
            host, port, type=socket.SOCK_STREAM
        )]
    if not addresses or any(not ip.is_global or ip.is_multicast for ip in addresses):
        raise CommercialError("成图链接指向非公开网络地址。")
    return str(addresses[0])


class CommercialClient:
    def __init__(self, endpoint: dict, transport=None):
        self.protocol = endpoint["provider_type"]
        self.model = endpoint["model_name"]
        self.model_basename = self.model.rsplit("/", 1)[-1].lower()
        self.key = endpoint.get("api_key") or ""
        self.supports_reference = bool(endpoint.get("supports_reference_image"))
        self.transport = transport
        try:
            root = httpx.URL(EndpointUpdate.validate_base_url(endpoint["base_url"]) or "")
        except (ValueError, httpx.InvalidURL):
            raise CommercialError("模型渠道接口地址无效。") from None
        if self.protocol not in PROTOCOLS or not root.host:
            raise CommercialError("请检查模型协议与接口地址。")
        self.root = root
        path = root.path.rstrip("/")
        if not path:
            path = "/v1beta" if self.protocol == "gemini_native" else "/v1"
        self.http = httpx.AsyncClient(base_url=root.copy_with(path=path + "/"), transport=transport,
                                     timeout=httpx.Timeout(240, connect=15))

    async def __aenter__(self):
        await self.http.__aenter__()
        return self

    async def __aexit__(self, *exc_info):
        await self.http.__aexit__(*exc_info)

    def _gemini_model(self):
        model = self.model.removeprefix("models/")
        if not re.fullmatch(r"[a-zA-Z0-9_.-]+", model) or model in (".", ".."):
            raise CommercialError("Gemini 模型名无效。")
        return "models/" + quote(model, safe="")

    async def _json(self, method, path, **kwargs):
        if not self.key or not self.key.isascii() or not self.key.isprintable():
            raise CommercialError("请填写有效的模型渠道 API Key。")
        headers = {"x-goog-api-key": self.key} if self.protocol == "gemini_native" else {"Authorization": "Bearer " + self.key}
        paid = method == "POST"
        uncertain = "生图请求已发出，渠道未返回可确认的结果，请先核查渠道任务与账单。"
        try:
            response = await self.http.request(method, path, headers=headers, **kwargs)
        except httpx.RequestError:
            if paid:
                raise CommercialSubmissionUncertain(uncertain) from None
            raise CommercialError("无法连接模型渠道，请检查网络和接口地址。") from None
        if not response.is_success:
            code = response.status_code
            if paid and (code >= 500 or code in (408, 504) or response.is_redirect):
                raise CommercialSubmissionUncertain(uncertain)
            advice = {401: "请检查 API Key", 403: "请检查渠道权限", 404: "请检查接口地址和模型名",
                      429: "请求受限，请检查额度和并发限制"}.get(code, "请检查协议、模型和请求参数")
            diagnostic = f"模型渠道返回 HTTP {code}，{advice}。"
            if paid and code in (400, 422) and (rejection := _size_rejection(response, self.protocol, diagnostic)):
                raise rejection
            raise CommercialError(diagnostic)
        try:
            payload = response.json()
        except ValueError:
            payload = None
        if not isinstance(payload, dict):
            if paid:
                raise CommercialSubmissionUncertain(uncertain)
            raise CommercialError("渠道返回的模型元数据格式无效。")
        if payload.get("error"):
            raise CommercialError("渠道返回业务错误，请核对模型名、调用权限和额度。")
        return payload

    async def test(self) -> dict:
        if self.protocol == "gemini_native":
            payload = await self._json("GET", self._gemini_model())
            methods = payload.get("supportedGenerationMethods")
            visible = bool(payload.get("name")) and (methods is None or "generateContent" in methods)
        else:
            payload = await self._json("GET", "models")
            models = payload.get("data")
            if not isinstance(models, list):
                raise CommercialError("此渠道未提供兼容的模型列表，无法通过元数据验证。")
            visible = any(isinstance(item, dict) and item.get("id") == self.model for item in models)
        if not visible:
            raise CommercialError("渠道未列出可用的指定模型，请核对模型名和访问权限。")
        return {"connected": True, "model_name": self.model, "provider_type": self.protocol, "message": "已读取模型元数据。"}

    async def generate(self, inputs: dict, references: dict[str, Path]) -> list[str]:
        if references and not self.supports_reference:
            raise CommercialError("所选渠道未启用参考图。")
        if "mask_image" in references and (self.protocol != "openai_images" or "base_image" not in references):
            raise CommercialError("局部遮罩重绘需要原图和支持遮罩的 Images 编辑渠道。")
        if inputs.get("mode") == "inpaint" and "mask_image" not in references:
            raise CommercialError("请提供局部重绘所需的遮罩。")
        count = inputs.get("batch_size", 1)
        if type(count) is not int or not 1 <= count <= 4:
            raise CommercialError("每次出图张数应为 1 至 4。")
        prompt = _prompt(inputs)
        ratio = inputs.get("aspect_ratio")
        resolution = inputs.get("resolution")
        if resolution is not None:
            if not isinstance(resolution, str) or resolution not in RESOLUTION_EDGES:
                raise CommercialError("清晰度应为 1K、2K 或 4K。")
            ratio = ratio or "1:1"
            if not isinstance(ratio, str) or not re.fullmatch(r"[1-9]\d{0,3}:[1-9]\d{0,3}", ratio):
                raise CommercialError("图片比例应采用 16:9 等格式。")
        payload = await self._request_generation(prompt, ratio, count, references, inputs.get("background"), resolution)
        if self.protocol == "openai_images":
            try:
                images = [image for item in payload.get("data", []) if (image := _image_item(item))]
            except TypeError:
                images = []
        else:
            try:
                images = _chat_sources(payload) if self.protocol == "openai_chat_image" else _gemini_sources(payload)
            except (AttributeError, TypeError):
                images = []
        if not images:
            raise CommercialError("渠道已响应，但没有返回可保存的图片。请核对模型输出能力、内容限制及账单。")
        return images

    async def _request_generation(self, prompt, ratio, count, refs, background, resolution):
        images_api = self.protocol == "openai_images"
        tiers = ("4K", "2K", "1K")
        configs = []
        requested_tiers = tiers[tiers.index(resolution):] if resolution else (None,)
        for tier in requested_tiers:
            if images_api:
                if tier:
                    config = {"size": _resolution_size(ratio, tier, self.model_basename)}
                else:
                    config = {"size": _dimensions(ratio, self.model)} if ratio else {}
            else:
                config = _multimodal_config(ratio, tier, self.model_basename, self.protocol == "gemini_native")
            if config not in configs:
                configs.append(config)
        # Only a specific, pre-generation size validation rejection permits a
        # second POST. Transport failures, business errors and 5xx propagate.
        while configs:
            config = configs.pop(0)
            try:
                if images_api:
                    return await self._images(prompt, count, refs, background, config)
                return await self._multimodal(prompt, count, refs, config)
            except _SizeRejection as exc:
                default = {key: value for key, value in config.items() if key not in ("size", "imageSize", "image_size")}
                if not resolution or default == config:
                    raise
                if exc.unsupported_field:
                    configs = [default]
                elif not configs:
                    raise

    async def _images(self, prompt, count, refs, background, size_config):
        if (count > 1 or refs) and single_text_image_only(self.protocol, self.root, self.model):
            raise CommercialError("火山 Seedream 3.0 文生图接口仅支持单张文生图。")
        fields = {"model": self.model, "prompt": prompt, **size_config}
        if count > 1:
            fields["n"] = count
        if background == "尝试抠图透明底" and self.model.startswith("gpt-image-"):
            fields["background"] = "transparent"
        if not refs:
            return await self._json("POST", "images/generations", json=fields)
        images = [path for _, path in _reference_images(refs)]
        field = "image[]" if len(images) > 1 else "image"
        with ExitStack() as stack:
            files = [(field, (path.name, stack.enter_context(path.open("rb")), _mime(path))) for path in images]
            if "mask_image" in refs:
                mask = _openai_mask(refs["mask_image"], refs["base_image"])
                files.append(("mask", ("mask.png", mask, "image/png")))
            return await self._json("POST", "images/edits", data=fields, files=files)

    async def _multimodal(self, prompt, count, refs, image_config):
        gemini = self.protocol == "gemini_native"
        if gemini and count > 1:
            prompt += f"\n请返回 {count} 张独立的成图。"
        parts = [{"text": prompt}] if gemini else [{"type": "text", "text": prompt}]
        for label, path in _reference_images(refs):
            mime = _mime(path)
            encoded = base64.b64encode(path.read_bytes()).decode("ascii")
            if gemini:
                parts.extend([{"text": label}, {"inlineData": {"mimeType": mime, "data": encoded}}])
            else:
                parts.extend([{"type": "text", "text": label},
                              {"type": "image_url", "image_url": {"url": f"data:{mime};base64,{encoded}"}}])
        if gemini:
            config = {"responseModalities": ["TEXT", "IMAGE"]}
            if image_config:
                config["imageConfig"] = image_config
            return await self._json("POST", self._gemini_model() + ":generateContent",
                                    json={"contents": [{"role": "user", "parts": parts}], "generationConfig": config})
        body = {"model": self.model, "modalities": ["image", "text"], "messages": [{"role": "user", "content": parts}]}
        if image_config:
            body["image_config"] = image_config
        if count > 1:
            body["n"] = count
        return await self._json("POST", "chat/completions", json=body)

    async def save_image(self, source: str, target: Path) -> None:
        tmp = None
        try:
            with NamedTemporaryFile(dir=target.parent, prefix=target.name + ".download-", delete=False) as out:
                tmp = Path(out.name)
                header = DATA_HEADER.match(source)
                if header:
                    data = source[header.end():]
                    if len(data) > 4 * ((MAX_IMAGE_BYTES + 2) // 3):
                        raise CommercialError("模型返回的成图超过单图大小上限。")
                    try:
                        out.write(base64.b64decode(data, validate=True))
                    except (ValueError, binascii.Error):
                        raise CommercialError("模型返回的图片编码无效。") from None
                else:
                    await self._download(source, out)
            try:
                with Image.open(tmp) as image:
                    image.verify()
            except (ValueError, OSError, SyntaxError, Image.DecompressionBombError):
                raise CommercialError("渠道返回的内容未通过图片校验。") from None
            tmp.replace(target)
        finally:
            if tmp is not None:
                tmp.unlink(missing_ok=True)

    async def _download(self, source, output):
        try:
            url = httpx.URL(source)
            for hop in range(6):
                if url.scheme not in ("http", "https") or not url.host or url.userinfo:
                    raise CommercialError("模型返回了无效的图片地址。")
                dest = url
                headers, extensions = {}, {}
                if _origin(url) != _origin(self.root):
                    ip = await _public_ip(url.host, url.port or (443 if url.scheme == "https" else 80))
                    dest = url.copy_with(host=ip)
                    headers["Host"] = url.netloc.decode("ascii")
                    extensions["sni_hostname"] = url.host
                # Fresh, credential-free connection per hop. Preserve the signed URL's
                # path/query and verify TLS against the original CDN hostname.
                async with httpx.AsyncClient(transport=self.transport, trust_env=False, timeout=60) as cdn:
                    async with cdn.stream("GET", dest, headers=headers, extensions=extensions) as response:
                        if response.is_redirect and "location" in response.headers and hop < 5:
                            location = url.join(response.headers["location"])
                            if url.scheme == "https" and location.scheme == "http":
                                raise CommercialError("成图下载链接重定向到了不安全的 HTTP 地址。")
                            url = location
                            continue
                        if not response.is_success:
                            raise CommercialError(f"模型成图下载失败（HTTP {response.status_code}）。")
                        async for chunk in response.aiter_bytes():
                            if output.tell() + len(chunk) > MAX_IMAGE_BYTES:
                                raise CommercialError("模型返回的成图超过单图大小上限。")
                            output.write(chunk)
                        return
        except (httpx.InvalidURL, httpx.RequestError, socket.gaierror):
            raise CommercialError("模型成图下载失败，请核对渠道记录和链接有效期。") from None
