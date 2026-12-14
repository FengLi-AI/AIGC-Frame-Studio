"""Only public Dify endpoints. Never forward service traces or provider errors to the browser."""
import asyncio
import json
from contextlib import asynccontextmanager
from dataclasses import dataclass
from pathlib import Path

import httpx

from app.agent.config import Connection
from app.common import ApiError

INPUTS = {"available_templates", "available_models", "selected_canvas_nodes"}
STAGES = {
    "读取客户资料": ("reading", "正在提取文档文字"),
    "识别需求与约束": ("understanding", "正在梳理需求"),
    "联网查证案例": ("research", "正在查找公开案例"),
    "核对来源": ("sources", "正在核对参考来源"),
    "设计搭档": ("writing", "正在组织回复"),
    "设计提案与计划": ("design", "正在整理设计方案"),
    "检查数量与约束": ("review", "正在核对数量和限制"),
    "只修正未通过的条目": ("revise", "正在修订方案"),
    "整理回复与校验计划": ("finish", "正在整理最终内容"),
}


@dataclass(frozen=True)
class Upload:
    path: Path
    mime: str
    filename: str

    @property
    def category(self):
        return "image" if self.mime.startswith("image/") else "document"


def failure(status=0, code=""):
    if status in (401, 403) or code in {"unauthorized", "app_unavailable"}:
        return ApiError(502, "DIFY_ACCESS", "Dify 拒绝访问。请管理员检查应用密钥和后端 API 开关。")
    if status == 429 or code in {"provider_quota_exceeded", "rate_limit_exceeded"}:
        return ApiError(503, "DIFY_LIMIT", "Dify 暂时限流或额度不足，请稍后再试。")
    if status == 413 or code in {"file_too_large", "unsupported_file_type"}:
        return ApiError(422, "DIFY_FILE", "Dify 不支持这份文件的格式或大小，请换用较小的图片或文档。")
    if code in {"conversation_not_exists", "conversation_completed", "conversation_not_found"}:
        return ApiError(409, "DIFY_CONVERSATION", "云端会话已失效，请保留所需内容后重置对话。")
    return ApiError(502, "DIFY_UPSTREAM", "设计助手没有完成本轮回复。请检查 Dify 的运行日志后重试。")


def check(response):
    if not response.is_success:
        try:
            code = response.json().get("code", "")
        except (ValueError, AttributeError):
            code = ""
        raise failure(response.status_code, str(code))


@asynccontextmanager
async def client(config: Connection):
    config.require()
    try:
        async with httpx.AsyncClient(
            base_url=config.url + "/", headers={"Authorization": "Bearer " + config.key},
            timeout=httpx.Timeout(100, connect=12, write=45), follow_redirects=False,
        ) as http:
            yield http
    except (httpx.TimeoutException, asyncio.TimeoutError):
        raise ApiError(504, "DIFY_TIMEOUT", "等待 Dify 超时，请稍后重试。") from None
    except httpx.HTTPError:
        raise ApiError(502, "DIFY_CONNECTION", "无法连接 Dify，请检查本机网络和服务地址。") from None


async def test(config):
    async with client(config) as http:
        info = await http.get("info")
        check(info)
        params = await http.get("parameters")
        check(params)
        try:
            meta = info.json()
            data = params.json()
            names = {item.get("variable") for group in data.get("user_input_form", [])
                     for item in group.values() if isinstance(item, dict)}
            if meta.get("mode") != "advanced-chat" or not INPUTS.issubset(names):
                raise ApiError(422, "DIFY_APP_MISMATCH", "请选用已发布、包含三个画布变量的 Frame Chatflow。")
            return {"connected": True, "mode": "dify", "app_name": meta["name"],
                    "file_upload": bool((data.get("file_upload") or {}).get("enabled"))}
        except (ValueError, KeyError, AttributeError, TypeError):
            raise failure() from None


async def upload(http, source, user):
    with source.path.open("rb") as handle:
        result = await http.post("files/upload", data={"user": user},
                                 files={"file": (source.filename, handle, source.mime)})
    check(result)
    try:
        file_id = result.json()["id"]
    except (ValueError, KeyError, TypeError):
        raise failure() from None
    if not isinstance(file_id, str) or not file_id:
        raise failure()
    return {"type": source.category, "transfer_method": "local_file", "upload_file_id": file_id}


async def stream(config, user, conversation, query, inputs, uploads):
    """Emit a small allow-list of statuses and one validated answer candidate.

    Frame's Chatflow validates the result at the end. A split Markdown fence or
    a late message_replace must never briefly show raw plans or thinking text.
    """
    async with client(config) as http:
        files = []
        for i, source in enumerate(uploads, start=1):
            yield "status", {"phase": "upload", "label": f"正在发送素材 {i}/{len(uploads)}"}
            files.append(await upload(http, source, user))

        body = {"user": user, "query": query, "inputs": inputs, "files": files,
                "conversation_id": conversation, "response_mode": "streaming", "auto_generate_name": False}
        yield "status", {"phase": "connecting", "label": "正在连接设计助手"}
        answer = ""
        complete = False
        last_phase = None
        async with http.stream("POST", "chat-messages", json=body) as response:
            if not response.is_success:
                await response.aread()
                check(response)
            async for line in response.aiter_lines():
                if not line.startswith("data:") or not line[5:].strip():
                    continue
                try:
                    event = json.loads(line[5:])
                except ValueError:
                    raise failure() from None
                if not isinstance(event, dict):
                    raise failure()
                kind = event.get("event")
                data = event.get("data")
                if not isinstance(data, dict):
                    data = {}
                cid = event.get("conversation_id")
                if cid:
                    if not isinstance(cid, str) or len(cid) > 256 or (conversation and conversation != cid):
                        raise failure()
                    conversation = cid
                if kind in ("error", "workflow_paused"):
                    raise failure(event.get("status"), str(event.get("code")))
                if kind == "node_started":
                    node = data.get("title")
                    if node == "读取客户资料" and not any(f["type"] == "document" for f in files):
                        continue
                    stage = STAGES.get(node)
                    if stage and stage[0] != last_phase:
                        last_phase = stage[0]
                        yield "status", {"phase": stage[0], "label": stage[1]}
                if kind in ("message", "message_replace", "agent_message"):
                    chunk = event.get("answer")
                    if not isinstance(chunk, str) or len(answer) + len(chunk) > 512_000:
                        raise failure()
                    answer = chunk if kind == "message_replace" else answer + chunk
                if kind == "workflow_finished" and data.get("status") in ("failed", "stopped", "paused"):
                    raise failure()
                if kind == "message_end":
                    complete = True

        if not complete or not answer.strip() or not conversation:
            raise failure()
        yield "final", {"answer": answer, "conversation_id": conversation}
