"""ComfyUI's local HTTP API. This adapter never receives any cloud credentials."""

import asyncio
import copy
import mimetypes
import re
from pathlib import Path

import httpx

from app.common import ApiError
from app.workflow_specs import comfy_url

POLL_DELAY = 1.0
MAX_WAIT = 3600
MAX_IMAGE_BYTES = 64 * 1024 * 1024
UNKNOWN = "未收到 ComfyUI 的排队回执。请先在该服务中核对队列，避免重复提交。"


def _fail(message, code="COMFYUI_ERROR"):
    raise ApiError(502, code, message)


def _safe_file(value):
    return (isinstance(value, str) and value not in ("", ".", "..") and len(value) < 512
            and not any(c in value for c in ("/", "\\", "\x00", ":")))


def _folder(value):
    if not isinstance(value, str) or value and not all(_safe_file(v) for v in value.split("/")):
        _fail("ComfyUI 返回了无效的文件位置。")
    return value


def _json(response):
    if not 200 <= response.status_code < 300:
        _fail(f"ComfyUI 返回 HTTP {response.status_code}，请检查服务地址与工作流。")
    try:
        obj = response.json()
    except (ValueError, UnicodeError):
        _fail("ComfyUI 未返回 JSON，请核对服务根地址。")
    if not isinstance(obj, dict):
        _fail("无法识别 ComfyUI 的响应。")
    return obj


def mapped_graph(binding, inputs, files):
    graph = copy.deepcopy(binding["graph"])
    for key, value in {**inputs, **binding["fixed"]}.items():
        target = binding["field_mappings"][key]
        if key.endswith("_asset_id"):
            value = files[key.removesuffix("_asset_id")]
        graph[target["nodeId"]]["inputs"][target["fieldName"]] = value
    return graph


class ComfyClient:
    def __init__(self, url, transport=None):
        self.client = httpx.AsyncClient(
            base_url=comfy_url(url) + "/", timeout=httpx.Timeout(90, connect=6),
            follow_redirects=False, trust_env=False, transport=transport,
        )

    async def __aenter__(self):
        return self

    async def __aexit__(self, *args):
        await self.client.aclose()
        if isinstance(args[1], httpx.HTTPError):
            _fail("连接 ComfyUI 失败，请确认服务已启动、地址正确并可从本机访问。", "COMFYUI_CONNECTION")

    async def upload(self, path: Path):
        with path.open("rb") as source:
            response = await self.client.post(
                "upload/image", data={"type": "input", "subfolder": "frame-studio", "overwrite": "false"},
                files={"image": (path.name, source, mimetypes.guess_type(path.name)[0] or "image/png")},
            )
        result = _json(response)
        if not _safe_file(result.get("name")):
            _fail("ComfyUI 未返回上传后的图片名。")
        folder = _folder(result.get("subfolder", ""))
        return (folder + "/" if folder else "") + result["name"]

    async def submit(self, graph, task_id):
        try:
            response = await self.client.post("prompt", json={"prompt": graph, "client_id": task_id})
        except (httpx.ConnectError, httpx.ConnectTimeout):
            _fail("无法连接到 ComfyUI，请启动服务并检查地址。", "COMFYUI_CONNECTION")
        except httpx.HTTPError:
            _fail(UNKNOWN, "COMFYUI_UNCERTAIN")
        if response.status_code in (400, 422):
            try:
                data = response.json()
            except ValueError:
                data = {}
            errors = data.get("node_errors") if isinstance(data, dict) else None
            names = "、".join(n for n in graph if isinstance(errors, dict) and n in errors)
            _fail("ComfyUI 未通过节点校验" + ("（" + names[:120] + "）" if names else "")
                  + "。请在服务端确认模型、节点和输入类型。", "COMFYUI_VALIDATION")
        if response.status_code >= 500:
            _fail(UNKNOWN, "COMFYUI_UNCERTAIN")
        if not response.is_success:
            _fail(f"ComfyUI 拒绝了提交（HTTP {response.status_code}），请核对地址与权限。")
        try:
            prompt_id = response.json().get("prompt_id")
        except (AttributeError, ValueError):
            prompt_id = None
        if not isinstance(prompt_id, str) or not re.fullmatch(r"[a-zA-Z0-9_-]{1,180}", prompt_id):
            _fail(UNKNOWN, "COMFYUI_UNCERTAIN")
        return prompt_id

    async def outputs(self, remote_id, output_node):
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,180}", remote_id):
            _fail("无效的 ComfyUI 任务号。")
        end = asyncio.get_running_loop().time() + MAX_WAIT
        failures = 0
        while asyncio.get_running_loop().time() < end:
            try:
                response = await self.client.get("history/" + remote_id)
                if response.status_code >= 500:
                    response.raise_for_status()
                result = _json(response).get(remote_id)
                failures = 0
            except httpx.HTTPError:
                failures += 1
                if failures >= 5:
                    _fail("暂时无法读取 ComfyUI 结果，请在原服务中核对任务状态。未重复发单。")
                result = None
            if isinstance(result, dict):
                status = result.get("status") or {}
                if status.get("status_str") in ("error", "failed"):
                    _fail("ComfyUI 执行失败，请查看该任务的节点日志。")
                outputs = result.get("outputs") or {}
                if outputs or status.get("completed"):
                    chosen = [outputs.get(output_node, {})] if output_node else outputs.values()
                    images = [im for group in chosen for im in (group.get("images") or [])
                              if isinstance(im, dict) and im.get("type") in ("output", "temp")]
                    if not output_node:
                        images = [im for im in images if im["type"] == "output"] or images
                    if not images:
                        _fail("ComfyUI 已完成，但未收到图片。请核对收图节点，如 SaveImage。")
                    if len(images) > 32:
                        _fail("一次返回超过 32 张图，请指定单个收图节点或减少批量。")
                    return images
            await asyncio.sleep(POLL_DELAY)
        _fail("等待 ComfyUI 超过一小时。原服务可能仍在执行，请先核对任务号。")

    async def download(self, image, destination):
        if not _safe_file(image.get("filename")):
            _fail("ComfyUI 返回了无效的图片名。")
        params = {"filename": image["filename"], "subfolder": _folder(image.get("subfolder", "")),
                  "type": image["type"]}
        async with self.client.stream("GET", "view", params=params) as response:
            if response.status_code != 200:
                _fail("未能从 ComfyUI 读取原图，请检查输出目录。")
            size = 0
            with destination.open("wb") as output:
                async for block in response.aiter_bytes():
                    size += len(block)
                    if size > MAX_IMAGE_BYTES:
                        _fail("ComfyUI 单张输出超过 64 MB。")
                    output.write(block)
            if not size:
                _fail("ComfyUI 返回了空图片。")
