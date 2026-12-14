"""Local canvas integration for the published Dify design Chatflow."""
import logging
from hashlib import sha256

from fastapi import APIRouter, Depends, Request, UploadFile
from fastapi.responses import FileResponse, StreamingResponse

from app.actor import require_admin
from app.agent import dify, files, plans, schema
from app.agent.config import ConfigUpdate
from app.agent.schema import dump
from app.common import ApiError, ok, require_canvas_project
from app.routers.projects import cleanup_deleted_files

router = APIRouter(tags=["画布设计助手"])
admin = [Depends(require_admin)]
BASE = "/projects/{project_id}/agent"
logger = logging.getLogger(__name__)


@router.get("/agent/config", dependencies=admin)
def config(request: Request):
    return ok(request.app.state.agent_config.get().public())


@router.put("/agent/config", dependencies=admin)
def configure(body: ConfigUpdate, request: Request):
    return ok(request.app.state.agent_config.update(body).public())


@router.post("/agent/test", dependencies=admin)
async def test(request: Request):
    return ok(await dify.test(request.app.state.agent_config.get().require()))


@router.get(BASE + "/messages")
def messages(project_id: str, request: Request):
    with request.app.state.db.read() as conn:
        require_canvas_project(conn, project_id)
        rows = conn.execute("SELECT * FROM agent_messages WHERE project_id=? ORDER BY rowid", (project_id,))
        return ok([schema.message_row(row) for row in rows])


def check_idle(state, project_id):
    if project_id in state.agent_busy:
        raise ApiError(409, "AGENT_BUSY", "这个项目正在等待设计助手回复，请稍后再试。")


@router.post(BASE + "/reset")
async def reset(project_id: str, request: Request):
    state = request.app.state
    check_idle(state, project_id)
    with state.db.write() as conn:
        require_canvas_project(conn, project_id)
        files.enqueue_cleanup(conn, project_id)
        conn.execute("DELETE FROM agent_files WHERE project_id=?", (project_id,))
        conn.execute("DELETE FROM agent_messages WHERE project_id=?", (project_id,))
        conn.execute("DELETE FROM agent_sessions WHERE project_id=?", (project_id,))
    cleanup_deleted_files(state.db, state.storage)
    return ok({"project_id": project_id})


@router.post(BASE + "/attachments")
def attach(project_id: str, file: UploadFile, request: Request):
    return ok(files.store(request.app.state, project_id, file))


@router.get(BASE + "/attachments/{attachment_id}/preview", response_class=FileResponse)
def preview(project_id: str, attachment_id: str, request: Request):
    state = request.app.state
    with state.db.read() as conn:
        row = files.attachment(conn, project_id, attachment_id)
        if row["kind"] != "image":
            raise ApiError(404, "NO_IMAGE_PREVIEW", "该附件没有图片预览。")
        return FileResponse(files.file_path(state.storage, row), media_type=row["mime_type"],
                            headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


def event(name, data):
    return f"event: {name}\ndata: {dump(data)}\n\n"


def deliver(mid, conversation, content, plan):
    yield event("delta", {"text": content})
    if plan:
        yield event("plan_card", {"message_id": mid, "plan": plan})
    yield event("done", {"message_id": mid, "conversation_id": conversation})


class TurnStream(StreamingResponse):
    """Clear the single-worker project lock even on cancelled/disconnected clients."""
    def __init__(self, content, headers, busy, pid):
        super().__init__(content, media_type="text/event-stream", headers=headers)
        self.busy, self.pid = busy, pid
        busy.add(pid)

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.busy.discard(self.pid)


@router.post(BASE + "/chat", response_class=StreamingResponse, responses={200: {"content": {"text/event-stream": {}}}})
async def chat(project_id: str, body: schema.Chat, request: Request):
    state = request.app.state
    check_idle(state, project_id)
    headers = {"Cache-Control": "no-store", "X-Accel-Buffering": "no"}
    with state.db.read() as conn:
        require_canvas_project(conn, project_id)
        config = state.agent_config.get().require()
        previous, replay = schema.lookup(conn, project_id, body, config.scope)
        if replay:
            return StreamingResponse(deliver(replay["id"], previous, replay["content"], replay["plan_card"]),
                                     media_type="text/event-stream", headers=headers)
        refs, uploads, attachments = files.resolve(conn, state.storage, project_id, body)
        routes = plans.catalog(conn, state.settings.get())

    user = "frame-" + sha256(project_id.encode()).hexdigest()[:32]
    inputs = {"available_templates": dump(routes["template"]), "available_models": dump(routes["model"]),
              "selected_canvas_nodes": dump(refs)}
    query = body.message or "帮我看看本轮素材，给出具体的设计建议。先不出图。"
    upstream_query = plans.prepare_query(query, refs)

    async def events():
        try:
            async for kind, value in dify.stream(config, user, previous, upstream_query, inputs, uploads):
                if kind == "status":
                    yield event("status", value)
                elif kind == "final":
                    content, plan = plans.split_answer(value["answer"], routes, refs, query)
                    conversation = value["conversation_id"]
                    if fix := plans.revision_request(plan, routes):
                        yield event("status", {"phase": "revise", "label": "正在核对画面素材与后期排版"})
                        # Reuse the same conversation. No file re-uploads, new tools or image submissions.
                        revised = None
                        async for step, revision in dify.stream(config, user, conversation, fix, inputs, []):
                            if step == "final":
                                _, revised = plans.split_answer(revision["answer"], routes, refs, query)
                        plan = plans.merge_revision(plan, revised)
                        if not plan:
                            content = "这份计划还不能直接生图，尚未提交任务。建议先生成无字素材，文字和精确拼形单独排版。"
                    with state.db.write() as conn:
                        require_canvas_project(conn, project_id)
                        if plan and (code := plans.trial_workflow(state, conn, project_id, plan["items"])):
                            plan["trial_workflow"] = code
                        mid = schema.save_turn(conn, project_id, body, refs, attachments, config.scope,
                                               conversation, content, plan)
                    for chunk in deliver(mid, conversation, content, plan):
                        yield chunk
        except ApiError as exc:
            yield event("error", {"code": exc.code, "message": exc.message})
        except Exception as exc:
            # Upstream exceptions can contain request fragments. Log only their type.
            logger.error("设计助手异常类型 %s", type(exc).__name__)
            yield event("error", {"code": "AGENT_FAILED", "message": "本轮对话未完成，请检查本机服务后重试。"})

    return TurnStream(events(), headers, state.agent_busy, project_id)


@router.post(BASE + "/plans/{plan_id}/execute")
async def execute(project_id: str, plan_id: str, body: plans.Confirm, request: Request):
    return ok(plans.execute(request.app.state, project_id, plan_id, body))
