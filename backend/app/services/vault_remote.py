"""Bridge a local workspace to a second installation acting as its team vault."""
import json
import tempfile
from contextlib import ExitStack
from pathlib import Path
from typing import Annotated, Literal
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, File, Form, Request, UploadFile
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse, StreamingResponse
from pydantic import Field, JsonValue, ValidationError
from starlette.background import BackgroundTask

from app.actor import get_actor
from app.common import ApiError, CREATION_STREAM_ID, new_id, ok, require_project, run_file_operation
from app.models import Identifier, StrictModel
from app.responses import Failure
from app.routers.assets import IMAGE_FORMATS
from app.routers.vault_intake import Submission
from app.routers.vault_review import project_statuses
from app.services.vault_files import clone_files
from app.services.vault_intake import existing_submission, recipe_param_names, save_submission, snapshot_source
from app.vault_store import (
    ImportDestination, PresetDestination, StylePreset, VaultItem, get_preset, get_vault, preset_dict, vault_dict,
)


API = "/api/v1"
INTERNAL = API + "/vault/_transfer"
HOP = "x-aigc-vault-hop"
SAFE_HEADERS = ("content-type", "content-disposition", "content-security-policy", "x-content-type-options",
                "content-range", "accept-ranges", "last-modified", "etag", "cache-control")
router = APIRouter(prefix="/vault/_transfer", include_in_schema=False)


class UseSharedVault(Exception):
    def __init__(self, response):
        self.response = response


async def shared_vault_response(request: Request, exc: UseSharedVault):
    return exc.response


def _parse(cls, body):
    try:
        return cls.model_validate(body)
    except ValidationError as exc:
        raise RequestValidationError(exc.errors()) from None


async def _json_body(request):
    try:
        return await request.json()
    except (ValueError, RecursionError):
        raise ApiError(422, "INVALID_REQUEST", "请求体需要使用有效的 JSON。") from None


def _public_response(request, data):
    try:
        model = request.scope["route"].response_model
        return JSONResponse(model.model_validate(ok(data)).model_dump(mode="json"))
    except (TypeError, ValueError, RecursionError):
        raise _transport_error() from None


def _safe_id(value):
    return (isinstance(value, str) and 0 < len(value) <= 256 and value not in (".", "..")
            and all(ord(c) >= 32 and ord(c) != 127 and c not in "/\\" for c in value))


class SourceRef(StrictModel):
    role: Identifier
    field: Identifier


class SourceSnapshot(StrictModel):
    source_type: Literal["generated", "local_upload"]
    source_asset_id: Identifier
    source_project_id: Identifier
    template_id: Identifier | None
    model_id: Identifier | None
    source_execution_mode: Literal["runninghub_workflow", "runninghub_webapp", "comfyui", "mock", "archived_workflow",
                                   "model_api", "local_cli"] | None
    engine_label: Identifier | None
    prompt: str | None
    params: dict[Identifier, JsonValue]
    refs: list[SourceRef]
    workflow_eligible: bool


@router.post("/submissions")
async def receive_snapshot(request: Request, recipe: Annotated[str, Form()], submission: Annotated[str, Form()],
                           files: Annotated[list[UploadFile], File()]):
    try:
        metadata = _parse(SourceSnapshot, json.loads(recipe)).model_dump()
        json.dumps(metadata["params"], allow_nan=False)
        application = _parse(Submission, json.loads(submission))
    except (ValueError, RecursionError):
        raise ApiError(422, "INVALID_REQUEST", "远程资产申请格式无效。") from None
    if application.asset_id != metadata["source_asset_id"] or len(files) != 1 + len(metadata["refs"]):
        raise ApiError(422, "INVALID_REQUEST", "图片与申请配方不一致。")
    state = request.app.state
    with state.db.read() as conn:
        template = conn.execute("SELECT * FROM templates WHERE id=? AND id<>'free_create' AND archived=0",
                                (metadata["template_id"],)).fetchone()
    workflow_mode = metadata["source_execution_mode"] in ("runninghub_workflow", "runninghub_webapp", "comfyui", "mock",
                                                         "archived_workflow")
    metadata["workflow_eligible"] = bool(metadata["workflow_eligible"] and workflow_mode and template and
                                         metadata["source_type"] == "generated" and not metadata["model_id"])
    if not metadata["workflow_eligible"]:
        metadata["template_id"] = None
    allowed = recipe_param_names(template)
    metadata["params"] = {key: value for key, value in metadata["params"].items() if key in allowed}
    if metadata["source_type"] == "local_upload":
        if metadata["refs"] or metadata["source_execution_mode"] is not None:
            raise ApiError(422, "INVALID_REQUEST", "本地上传参考图不能携带生成任务或配方参考图。")
        metadata.update(engine_label="本地参考图", prompt=None, params={}, model_id=None)
    item = await save_submission(state.db, state.storage, metadata, [f.file for f in files],
                                 application.submission_type, application.preset_name, get_actor(request).name)
    return ok(item)


@router.post("/existing")
async def existing_copy(body: Submission, request: Request):
    """Allow a designer to reuse the vault's snapshot after deleting their source project."""
    state = request.app.state
    with state.db.write() as conn:
        current = existing_submission(conn, body.asset_id, body.submission_type, body.preset_name)
        if current is not None:
            return ok(current)
        saved = conn.execute("""SELECT 1 FROM vault_items WHERE COALESCE(source_asset_id, local_asset_id)=?
                                AND status='approved'""", (body.asset_id,)).fetchone()
    if not saved:
        return ok(None)
    metadata, paths = await run_file_operation(snapshot_source, state.db, state.storage, body.asset_id)
    return ok(await save_submission(state.db, state.storage, metadata, paths,
                                    body.submission_type, body.preset_name, get_actor(request).name))


@router.post("/stream-statuses")
def shared_stream_statuses(asset_ids: list[Identifier], request: Request):
    return ok(project_statuses(request.app.state.db, CREATION_STREAM_ID, asset_ids))


@router.get("/manifest/{kind}/{key}")
def transfer_manifest(kind: Literal["items", "presets"], key: str, request: Request):
    with request.app.state.db.read() as conn:
        if kind == "presets":
            return ok(preset_dict(get_preset(conn, key)))
        row = get_vault(conn, key)
        if row["status"] != "approved":
            raise ApiError(404, "VAULT_ITEM_NOT_FOUND", "找不到已上架的公共库资产。")
        return ok(vault_dict(row))


def _transport_error():
    return ApiError(502, "VAULT_SERVER_UNAVAILABLE", "暂时无法连接团队资产库，请检查公共库地址或稍后重试。")


def _content_headers(response):
    return {k: response.headers[k] for k in SAFE_HEADERS if k in response.headers}


def _check_shared(response):
    try:
        if response.is_redirect:
            raise _transport_error()
        if not response.is_success:
            failure = Failure.model_validate_json(response.content)
            raise UseSharedVault(JSONResponse(failure.model_dump(mode="json", exclude_none=True),
                                              status_code=response.status_code))
        result = response.json()
        if result["ok"] is not True:
            raise _transport_error()
        return result["data"]
    except (KeyError, TypeError, ValueError, RecursionError):
        raise _transport_error() from None


async def _send_source(client, state, request):
    body = _parse(Submission, await _json_body(request))
    # An already submitted snapshot remains reusable after a project or its files are deleted.
    existing = _check_shared(await client.post(INTERNAL + "/existing", json=body.model_dump()))
    if existing is not None:
        return existing
    recipe, paths = await run_file_operation(snapshot_source, state.db, state.storage, body.asset_id)
    if recipe["source_type"] == "template_sync":
        recipe["source_type"] = "generated"
    with ExitStack() as stack:
        try:
            images = [("files", ("asset", stack.enter_context(path.open("rb")), "application/octet-stream"))
                      for path in paths]
        except FileNotFoundError:
            raise ApiError(404, "ASSET_FILE_NOT_FOUND", "来源图片已被清理，请重新选择素材。") from None
        response = await client.post(INTERNAL + "/submissions", files=images,
                                     data={"recipe": json.dumps(recipe, ensure_ascii=False),
                                           "submission": body.model_dump_json()})
    return _check_shared(response)


async def _download(client, path, out):
    async with client.stream("GET", path) as response:
        if not response.is_success:
            await response.aread()
            _check_shared(response)
        headers = _content_headers(response)
        mime = headers.get("content-type", "").split(";", 1)[0].lower()
        if mime not in {entry[1] for entry in IMAGE_FORMATS.values()} | {"image/svg+xml"}:
            raise _transport_error()
        headers["x-content-type-options"] = "nosniff"
        headers["content-security-policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
        async for chunk in response.aiter_bytes(256 * 1024):
            out.write(chunk)
        return headers, response.status_code


def _copy_chunks(source):
    while chunk := source.read(256 * 1024):
        yield chunk


def _client(state, base, request):
    actor = get_actor(request)
    headers = {"X-Actor-Role": actor.role, "X-Actor-Name": quote(actor.name, safe=""), HOP: "1"}
    return httpx.AsyncClient(base_url=base, headers=headers, timeout=httpx.Timeout(45, connect=4),
                             transport=getattr(state, "vault_http_transport", None), trust_env=False,
                             follow_redirects=False)


async def _passthrough(client, request):
    path = quote(request.scope["path"], safe="/")
    if request.method == "GET" and (path.endswith(("/file", "/svg")) or "/refs/" in path):
        staged = tempfile.SpooledTemporaryFile(max_size=1024 * 1024)
        try:
            headers, code = await _download(client, path, staged)
            staged.seek(0)
            return StreamingResponse(_copy_chunks(staged), status_code=code, headers=headers,
                                     background=BackgroundTask(staged.close))
        except BaseException:
            staged.close()
            raise
    if path == API + "/vault/uploads" and request.method == "POST":
        form = await request.form()
        file = form.get("file")
        if not hasattr(file, "file"):
            raise ApiError(422, "INVALID_REQUEST", "请选择要申请入库的图片。")
        await file.seek(0)
        response = await client.post(path, files={"file": ("reference", file.file, file.content_type or "image/png")})
    else:
        args = {}
        if request.method == "POST":
            args = {"content": await request.body(), "headers": {"Content-Type": "application/json"}}
        response = await client.request(request.method, path, params=request.query_params.multi_items(), **args)
    # Reject redirects to another server; never forward credentials or cookies between sites.
    return _public_response(request, _check_shared(response))


class TransferEvent(StrictModel):
    id: Annotated[str, Field(pattern=r"^transfer_[0-9a-f]{32}$")]
    target_id: Identifier
    action: Literal["remix", "import_canvas", "use_as_reference", "preset_use"]


# Created only for installations participating in a cross-workspace transfer.
# A workstation keeps an outbox until its server acknowledges the counter.
# The vault records the same event ID atomically with the counter increment.
TRANSFER_SCHEMA = """CREATE TABLE IF NOT EXISTS vault_transfer_events (
    id TEXT PRIMARY KEY, origin TEXT NOT NULL, target_id TEXT NOT NULL, action TEXT NOT NULL)"""


@router.post("/events")
def count_transfer(body: TransferEvent, request: Request):
    db = request.app.state.db
    with db.write() as conn:
        conn.execute(TRANSFER_SCHEMA)
        existing = conn.execute("SELECT * FROM vault_transfer_events WHERE id=?", (body.id,)).fetchone()
        if existing and (existing["origin"], existing["target_id"], existing["action"]) != (
                "", body.target_id, body.action):
            raise ApiError(409, "INVALID_REQUEST", "这个导入请求号已用于其他资产。")
        if body.action == "preset_use":
            table, counter = "style_presets", "usage_count"
        else:
            table = "vault_items"
            counter = "import_count" if body.action in ("import_canvas", "use_as_reference") else "remix_count"
        if not existing:
            # Once files have actually been copied, a concurrent archive still retains its historical usage.
            allowed = ("active", "archived") if body.action == "preset_use" else ("approved", "archived")
            updated = conn.execute(f"UPDATE {table} SET {counter}={counter}+1 WHERE id=? AND status IN (?,?)",
                                   (body.target_id, *allowed)).rowcount
            if updated != 1:
                raise ApiError(404, "STYLE_PRESET_NOT_FOUND" if body.action == "preset_use" else "VAULT_ITEM_NOT_FOUND",
                               "找不到要记录使用情况的资产。")
            if body.action in ("import_canvas", "use_as_reference"):
                split = "canvas_count" if body.action == "import_canvas" else "reference_count"
                conn.execute(f"UPDATE vault_items SET {split}={split}+1 WHERE id=?", (body.target_id,))
            conn.execute("INSERT INTO vault_transfer_events VALUES (?,?,?,?)",
                         (body.id, "", body.target_id, body.action))
        row = conn.execute(f"SELECT {counter} FROM {table} WHERE id=?", (body.target_id,)).fetchone()
        return ok({"count": row[0]})


def _clone_and_enqueue(state, project_id, main, refs, origin, event):
    with ExitStack() as cleanup:
        with state.db.write() as conn:
            result = clone_files(conn, state.storage, project_id, main, refs, cleanup)
            conn.execute(TRANSFER_SCHEMA)
            conn.execute("INSERT INTO vault_transfer_events VALUES (?,?,?,?)",
                         (event.id, origin, event.target_id, event.action))
        cleanup.pop_all()
    return result


async def _deliver_event(client, db, event):
    try:
        response = await client.post(INTERNAL + "/events", json=event.model_dump(),
                                     timeout=httpx.Timeout(4, connect=2))
        ack = _check_shared(response)
        count = ack["count"]
        if type(count) is not int:
            return None
    except (httpx.RequestError, ApiError, UseSharedVault, KeyError, TypeError):
        # The central update might already have committed. Keep the ID for a safe retry.
        return None
    with db.write() as conn:
        conn.execute("DELETE FROM vault_transfer_events WHERE id=? AND origin<>''", (event.id,))
    return count


async def _deliver_backlog(client, db, origin):
    with db.read() as conn:
        if not conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='vault_transfer_events'").fetchone():
            return
        rows = conn.execute("""SELECT id, target_id, action FROM vault_transfer_events
                               WHERE origin=? ORDER BY rowid LIMIT 12""", (origin,)).fetchall()
    for row in rows:
        if await _deliver_event(client, db, TransferEvent(**dict(row))) is None:
            break


async def _retrieve(client, state, request, origin, kind, key):
    body = await _json_body(request)
    destination = _parse(PresetDestination if kind == "presets" else ImportDestination, body)
    with state.db.read() as conn:
        require_project(conn, destination.project_id)
    raw = _check_shared(await client.get(f"{INTERNAL}/manifest/{kind}/{quote(key, safe='')}"))
    try:
        model = StylePreset if kind == "presets" else VaultItem
        manifest = model.model_validate(raw).model_dump(mode="json")
        vault_id = manifest["vault_item_id"] if kind == "presets" else manifest["id"]
        if manifest["id"] != key or not _safe_id(vault_id) or (kind == "items" and manifest["status"] != "approved"):
            raise _transport_error()
        urls = f"{API}/vault/items/{quote(vault_id, safe='')}"
        refs = manifest["reference_assets"] if kind == "presets" or destination.action == "remix" else []
        selected = [(ref["role"], ref["index"]) for ref in refs]
        if any(index < 0 for _, index in selected):
            raise _transport_error()
    except (ValueError, KeyError, TypeError, RecursionError):
        raise _transport_error() from None
    # All file requests stay on the configured origin. Never follow URLs from the manifest.
    with tempfile.TemporaryDirectory() as temp:
        folder = Path(temp)
        main = None
        if kind == "items":
            main = folder / "main"
            with main.open("wb") as out:
                await _download(client, urls + "/file", out)
        local_refs = []
        for position, (role, index) in enumerate(selected):
            local = folder / f"ref-{position}"
            with local.open("wb") as out:
                await _download(client, f"{urls}/refs/{index}", out)
            local_refs.append((role, local, refs[position].get("field")))
        action = "preset_use" if kind == "presets" else destination.action
        if action == "use_as_reference" and "reference_count" not in raw:
            # v2.0 remote libraries can only accept the combined transfer event.
            action = "import_canvas"
        event = TransferEvent(id=new_id("transfer"), target_id=key, action=action)
        asset, copied = await run_file_operation(_clone_and_enqueue, state, destination.project_id, main,
                                                 local_refs, origin, event)
    count = await _deliver_event(client, state.db, event)
    if kind == "presets":
        if count is not None:
            manifest["usage_count"] = count
        return {"preset": manifest, "reference_assets": copied}
    return {"asset": asset, "reference_assets": copied}


async def forward_if_shared(request: Request):
    """Router dependency. All targets share normal actor parsing and error handlers."""
    path = request.url.path
    state = request.app.state
    origin = state.settings.get()["vault_server_url"]
    hop = request.headers.get(HOP)
    if origin and hop:
        raise ApiError(508, "VAULT_PROXY_LOOP", "公共库服务器又配置了转发地址，请将公共库服务设为本地模式。")
    if path.startswith(INTERNAL + "/"):
        if hop != "1":
            raise ApiError(404, "HTTP_404", "找不到请求的资源。")
        return
    if not origin:
        return
    if any(not _safe_id(str(value)) for value in request.path_params.values()):
        raise ApiError(422, "INVALID_REQUEST", "资源标识无效。")
    base = urlsplit(origin)
    if base.netloc == request.url.netloc and not base.path.strip("/"):
        raise ApiError(508, "VAULT_PROXY_LOOP", "公共库服务地址不能指向当前服务。")
    try:
        async with _client(state, origin, request) as client:
            await _deliver_backlog(client, state.db, origin)
            params = request.path_params
            if (request.method == "GET" and path == API + "/vault/statuses" and
                    request.query_params.get("project_id", "").strip() == CREATION_STREAM_ID):
                with state.db.read() as conn:
                    keys = [r[0] for r in conn.execute("SELECT id FROM assets WHERE project_id=?", (CREATION_STREAM_ID,))]
                data = _check_shared(await client.post(INTERNAL + "/stream-statuses", json=keys)) if keys else {}
            elif request.method == "POST" and path == API + "/vault/submissions":
                data = await _send_source(client, state, request)
            elif request.method == "POST" and path.endswith("/import-to-project") and "vault_id" in params:
                data = await _retrieve(client, state, request, origin, "items", params["vault_id"])
            elif request.method == "POST" and path.endswith("/use") and "preset_id" in params:
                data = await _retrieve(client, state, request, origin, "presets", params["preset_id"])
            else:
                raise UseSharedVault(await _passthrough(client, request))
            raise UseSharedVault(_public_response(request, data))
    except (httpx.HTTPError, httpx.InvalidURL):
        raise _transport_error() from None
