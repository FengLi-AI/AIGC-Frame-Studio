from fastapi import APIRouter, Depends, Request

from app.actor import require_admin
from app.cli_providers import CLI_MODEL_IDS, list_cli_models
from app.common import ApiError, ok
from app.model_endpoints import (
    PRESET_IDS, EndpointUpdate, ModelCheck, PublicEndpoint, endpoint_configured,
    public_endpoint, require_endpoint, url_origin,
)
from app.models import Identifier
from app.responses import ResourceId, Success
from app.routers.cli_providers import ensure_cli_probed
from app.services.commercial_client import CommercialClient, CommercialError

router = APIRouter(tags=["模型渠道"])


@router.get("/models", response_model=Success[list[PublicEndpoint]])
async def list_models(request: Request):
    await ensure_cli_probed(request)
    with request.app.state.db.read() as conn:
        rows = conn.execute("SELECT * FROM model_endpoints ORDER BY rowid").fetchall()
        endpoints = [public_endpoint(row) for row in rows]
        # Existing v1 custom IDs take precedence if they match a new CLI ID.
        existing_ids = {row["id"] for row in rows}
        endpoints.extend(model for model in list_cli_models(conn) if model["id"] not in existing_ids)
        return ok(endpoints)


@router.put("/models/{model_id}", response_model=Success[PublicEndpoint], dependencies=[Depends(require_admin)])
def upsert_model(model_id: Identifier, body: EndpointUpdate, request: Request):
    changes = body.model_dump(exclude_none=True)
    with request.app.state.db.write() as conn:
        old = conn.execute("SELECT * FROM model_endpoints WHERE id = ?", (model_id,)).fetchone()
        if model_id in CLI_MODEL_IDS and old is None:
            raise ApiError(409, "BUILTIN_MODEL", "请在本机 CLI 渠道设置中管理此模型。")
        if old is None and not (changes.get("name") and changes.get("provider_type")):
            raise ApiError(422, "MODEL_FIELDS_REQUIRED", "新建模型渠道时请填写展示名称和协议类型。")

        # The GET value may be posted back unchanged. A stale mask must never
        # become a credential, including when another editor has rotated the key.
        key = changes.get("api_key")
        if key and "****" in key:
            if old is None or key != public_endpoint(old)["api_key"]:
                raise ApiError(422, "INVALID_MASKED_KEY", "这不是当前密钥的脱敏显示值，请重新加载或输入新密钥。")
            changes.pop("api_key")

        if old and old["api_key"] and old["base_url"] and "base_url" in changes and "api_key" not in changes:
            if url_origin(changes["base_url"]) != url_origin(old["base_url"]):
                raise ApiError(422, "MODEL_KEY_REQUIRED_FOR_ORIGIN", "更换渠道站点时，请重新输入该站点的密钥，或提交空密钥清除旧值。")

        if old is None:
            # Column names are constrained by EndpointUpdate; values are parameters.
            columns = list(changes)
            placeholders = ", ".join("?" for _ in columns)
            conn.execute(
                f"INSERT INTO model_endpoints (id, {', '.join(columns)}) VALUES (?, {placeholders})",
                (model_id, *changes.values()),
            )
        elif changes:
            assignments = ", ".join(f"{key} = ?" for key in changes)
            conn.execute(f"UPDATE model_endpoints SET {assignments} WHERE id = ?", (*changes.values(), model_id))
        result = public_endpoint(require_endpoint(conn, model_id))
    return ok(result)


@router.delete("/models/{model_id}", response_model=Success[ResourceId], dependencies=[Depends(require_admin)])
def delete_model(model_id: Identifier, request: Request):
    with request.app.state.db.write() as conn:
        require_endpoint(conn, model_id)
        if model_id in PRESET_IDS:
            raise ApiError(409, "BUILTIN_MODEL", "内置预设可停用，请在设置页关闭此渠道。")
        if conn.execute(
            "SELECT 1 FROM templates WHERE execution_mode = 'model_api' AND runninghub_id = ? LIMIT 1", (model_id,),
        ).fetchone():
            raise ApiError(409, "MODEL_IN_USE", "请先解除模板与此模型渠道的绑定，再删除渠道。")
        if conn.execute(
            "SELECT 1 FROM tasks WHERE model_id = ? AND status IN ('queued', 'running') LIMIT 1", (model_id,),
        ).fetchone():
            raise ApiError(409, "MODEL_HAS_ACTIVE_TASKS", "此模型渠道仍有生成任务，任务结束后可以删除。")
        conn.execute("DELETE FROM model_endpoints WHERE id = ?", (model_id,))
    return ok({"id": model_id})


@router.post("/models/{model_id}/test", response_model=Success[ModelCheck], dependencies=[Depends(require_admin)])
async def test_model(model_id: Identifier, request: Request):
    with request.app.state.db.read() as conn:
        endpoint = dict(require_endpoint(conn, model_id))
    if not endpoint_configured(endpoint):
        raise ApiError(400, "MODEL_NOT_CONFIGURED", "请先填写此渠道的接口地址、模型名和 API Key。")
    try:
        async with CommercialClient(endpoint) as client:
            result = await client.test()
    except CommercialError as exc:
        raise ApiError(502, "MODEL_CONNECTION_FAILED", str(exc)) from exc
    return ok({"connected": result["connected"], "detail": {
        key: result[key] for key in ("model_name", "provider_type", "message")
    }})
