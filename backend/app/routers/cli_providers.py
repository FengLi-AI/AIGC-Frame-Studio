import asyncio

from fastapi import APIRouter, Request
from typing import Literal

from pydantic import BaseModel, Field, StrictBool

from app.cli_providers import PROVIDERS, cli_record, public_provider
from app.common import ApiError, ok
from app.models import StrictModel
from app.responses import Success
from app.services.cli_runner import probe, validate_custom_path

router = APIRouter(tags=["本机生图渠道"])


class Detect(StrictModel):
    custom_binary_path: str | None = Field(None, max_length=4096)


class Update(Detect):
    enabled: StrictBool | None = None


class CLIStatus(BaseModel):
    id: str
    name: str
    model_id: str
    binary_name: str
    custom_binary_path: str
    detected: bool
    resolved_path: str | None
    logged_in: bool
    account_label: str | None
    supports_reference_image: bool
    max_reference_images: int
    enabled: bool
    implementation_status: Literal["ready", "adapter_ready"]
    status_message: str
    last_success: str | None = None
    last_failure: str | None = None
    last_failure_code: str | None = None


async def _refresh(db, key, body=None, only_unchecked=False):
    with db.read() as conn:
        row = cli_record(conn, key)
    if only_unchecked and row["checked"]:
        return public_provider(row)
    custom = row["custom_binary_path"]
    if body is not None and body.custom_binary_path is not None:
        custom = validate_custom_path(key, body.custom_binary_path)
    enabled = getattr(body, "enabled", None)
    status = await probe(key, custom)
    with db.write() as conn:
        # Another request may have changed the selected binary during this probe.
        cursor = conn.execute("""
            UPDATE cli_providers SET custom_binary_path=?, enabled=COALESCE(?,enabled),
              detected=?, resolved_path=?, logged_in=?, checked=1, status_message=?, revision=revision+1
            WHERE id=? AND revision=?
        """, (custom, enabled, status["detected"], status["resolved_path"], status["logged_in"],
              status["status_message"], key, row["revision"]))
        if not cursor.rowcount and body is not None:
            raise ApiError(409, "CLI_CONFIG_CHANGED", "渠道配置已更新，请重新检测后再保存。")
        return public_provider(cli_record(conn, key))


async def ensure_cli_probed(request: Request):
    state = request.app.state
    if not hasattr(state, "cli_probe_lock"):
        state.cli_probe_lock = asyncio.Lock()
    async with state.cli_probe_lock:
        with state.db.read() as conn:
            rows = [cli_record(conn, key) for key in PROVIDERS]
        if all(row["checked"] for row in rows):
            return [public_provider(row) for row in rows]
        return await asyncio.gather(*(_refresh(state.db, key, only_unchecked=True) for key in PROVIDERS))


def _delivery_history(db, providers):
    # Login checks cannot establish quota. Report only dated outcomes from this
    # local installation and never return command output or design prompts.
    with db.read() as conn:
        rows = conn.execute("""
            SELECT model_id, status, updated_at, json_extract(binding_json, '$.error_code') AS code
            FROM tasks WHERE execution_mode='local_cli' AND status IN ('succeeded','failed')
            ORDER BY updated_at DESC
        """)
        by_id = {p["model_id"]: p for p in providers}
        for row in rows:
            p = by_id.get(row["model_id"])
            if not p:
                continue
            if row["status"] == "succeeded":
                p.setdefault("last_success", row["updated_at"])
            elif row["code"] != "CLI_SELECTION_REQUIRED" and "last_failure" not in p:
                p.update(last_failure=row["updated_at"], last_failure_code=row["code"])
    return providers


@router.get("/cli-providers", response_model=Success[list[CLIStatus]])
async def list_providers(request: Request):
    return ok(_delivery_history(request.app.state.db, await ensure_cli_probed(request)))


@router.post("/cli-providers/{provider_id}/detect", response_model=Success[CLIStatus])
async def detect_provider(provider_id: str, request: Request, body: Detect | None = None):
    return ok(_delivery_history(request.app.state.db, [await _refresh(request.app.state.db, provider_id, body)])[0])


@router.put("/cli-providers/{provider_id}", response_model=Success[CLIStatus])
async def update_provider(provider_id: str, body: Update, request: Request):
    return ok(_delivery_history(request.app.state.db, [await _refresh(request.app.state.db, provider_id, body)])[0])
