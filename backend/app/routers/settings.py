from fastapi import APIRouter, Depends, Request

from app.actor import require_admin
from app.cli_providers import list_cli_models
from app.common import ApiError, ok
from app.config import public_settings
from app.model_endpoints import endpoint_configured
from app.models import SettingsUpdate
from app.services.runninghub_client import RunningHubClient, RunningHubError
from app.responses import Success, ConnectionCheck, Health, Settings
from app.routers.cli_providers import ensure_cli_probed


router = APIRouter(tags=["系统和设置"])
VERSION = "3.0.0-preview.1"


@router.get("/health", response_model=Success[Health])
async def health(request: Request):
    settings = request.app.state.settings.get()
    live = False
    if not settings["mock_mode"]:
        if settings["api_key"]:
            live = True
        else:
            with request.app.state.db.read() as db:
                live = any(endpoint_configured(row) for row in db.execute(
                    "SELECT base_url, model_name, api_key FROM model_endpoints"
                ))
            if not live:
                await ensure_cli_probed(request)
                with request.app.state.db.read() as db:
                    live = bool(list_cli_models(db)) or bool(db.execute(
                        "SELECT 1 FROM templates WHERE archived=0 AND execution_mode='comfyui' LIMIT 1"
                    ).fetchone())
    with request.app.state.db.read() as db:
        active = db.execute("SELECT COUNT(*) FROM tasks WHERE status IN ('queued','running')").fetchone()[0]
    return ok({"version": VERSION, "mode": "live" if live else "mock", "active_tasks": active})


@router.get("/settings", response_model=Success[Settings])
def get_settings(request: Request):
    return ok(public_settings(request.app.state.settings.get()))


@router.put("/settings", response_model=Success[Settings], dependencies=[Depends(require_admin)])
def update_settings(change: SettingsUpdate, request: Request):
    return ok(public_settings(request.app.state.settings.update(change)))


@router.post("/settings/test-runninghub", response_model=Success[ConnectionCheck], dependencies=[Depends(require_admin)])
async def test_runninghub(request: Request):
    settings = request.app.state.settings.get()
    if not settings["api_key"]:
        raise ApiError(400, "API_KEY_MISSING", "请先保存 RunningHub API Key。")
    try:
        async with RunningHubClient(settings["base_url"], settings["api_key"]) as client:
            account = await client.account()
    except RunningHubError as exc:
        raise ApiError(502, "RUNNINGHUB_CONNECTION_FAILED", str(exc)) from exc
    return ok({"connected": True, "account": account})
