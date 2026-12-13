"""Vault file access and transfers between the shared library and local projects."""
import json
import mimetypes
from contextlib import ExitStack
from typing import Literal

from fastapi import APIRouter, Depends, Request
from fastapi.responses import FileResponse

from app.actor import get_actor
from app.common import ApiError, ok
from app.models import StrictModel
from app.responses import Success
from app.routers import vault_intake, vault_review
from app.services import vault_remote
from app.services.vault_files import clone_files
from app.vault_store import (
    VaultItem, vault_dict, ImportDestination, ImportedItem, PresetDestination, UsedPreset, get_preset, get_vault, preset_dict, vault_path,
)


router = APIRouter(tags=["资产库"], dependencies=[Depends(vault_remote.forward_if_shared)])
for group in (vault_intake, vault_review, vault_remote):
    router.include_router(group.router)


class TrackRequest(StrictModel):
    action: Literal["download", "remix", "import_canvas"]


COUNTERS = {"import_canvas": "import_count", "use_as_reference": "import_count",
            "remix": "remix_count", "download": "download_count"}
FILE_DESCRIPTION = {200: {"content": {"image/*": {"schema": {"type": "string", "format": "binary"}}}}}


def unavailable():
    return ApiError(404, "VAULT_ITEM_NOT_FOUND", "找不到这条公共库资产或图片。")


def approved_item(conn, vault_id):
    item = get_vault(conn, vault_id)
    if item["status"] != "approved":
        raise unavailable()
    return item


@router.get("/vault/items/{vault_id}", response_model=Success[VaultItem])
def item_detail(vault_id: str, request: Request):
    """Recheck public visibility when tracing an imported image to its recipe."""
    with request.app.state.db.read() as conn:
        return ok(vault_dict(approved_item(conn, vault_id)))


@router.get("/vault/my-submissions", response_model=Success[list[VaultItem]])
def my_submissions(request: Request):
    """Use only the resolved local actor, never a caller-specified applicant filter."""
    with request.app.state.db.read() as conn:
        rows = conn.execute("""SELECT * FROM vault_items WHERE applicant_name=?
                               ORDER BY created_at DESC, rowid DESC""", (get_actor(request).name,))
        return ok([vault_dict(row) for row in rows])


def image_response(request, vault_id, kind, index=None):
    state = request.app.state
    actor = get_actor(request)
    with state.db.read() as conn:
        row = get_vault(conn, vault_id)
        if row["status"] != "approved" and (
            row["status"] == "archived" or
            (actor.role == "member" and actor.name != row["applicant_name"])
        ):
            raise unavailable()
        if kind == "ref":
            refs = json.loads(row["reference_assets_json"])
            if not 0 <= index < len(refs):
                raise unavailable()
            relative = refs[index]["file_path"]
            mime = refs[index].get("mime_type") or mimetypes.guess_type(relative)[0]
        elif kind == "svg":
            relative, mime = row["svg_file_path"], "image/svg+xml"
        else:
            relative, mime = row["file_path"], row["mime_type"]
        path = vault_path(state.storage, relative)
    return FileResponse(path, media_type=mime or "application/octet-stream",
                        headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
                                 "Content-Security-Policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'"})


@router.get("/vault/items/{vault_id}/file", response_class=FileResponse, responses=FILE_DESCRIPTION)
def main_image(vault_id: str, request: Request):
    return image_response(request, vault_id, "main")


@router.get("/vault/items/{vault_id}/refs/{ref_index}", response_class=FileResponse, responses=FILE_DESCRIPTION)
def reference_image(vault_id: str, ref_index: int, request: Request):
    return image_response(request, vault_id, "ref", ref_index)


@router.get("/vault/items/{vault_id}/svg", response_class=FileResponse, responses=FILE_DESCRIPTION)
def vector_image(vault_id: str, request: Request):
    return image_response(request, vault_id, "svg")


def reference_paths(storage, row):
    return [(ref["role"], vault_path(storage, ref["file_path"]), ref.get("field"))
            for ref in json.loads(row["reference_assets_json"])]


def increment_counter(conn, vault_id, action):
    counter = COUNTERS[action]
    if action in ("import_canvas", "use_as_reference"):
        split = "canvas_count" if action == "import_canvas" else "reference_count"
        conn.execute(f"UPDATE vault_items SET {split}={split}+1 WHERE id=?", (vault_id,))
    conn.execute(f"UPDATE vault_items SET {counter}={counter}+1 WHERE id=?", (vault_id,))


@router.post("/vault/items/{vault_id}/import-to-project", response_model=Success[ImportedItem])
def import_item(vault_id: str, body: ImportDestination, request: Request):
    state = request.app.state
    with ExitStack() as cleanup:
        with state.db.write() as conn:
            row = approved_item(conn, vault_id)
            refs = reference_paths(state.storage, row) if body.action == "remix" else []
            asset, copies = clone_files(conn, state.storage, body.project_id,
                                        vault_path(state.storage, row["file_path"]), refs, cleanup)
            increment_counter(conn, vault_id, body.action)
        cleanup.pop_all()
    return ok({"asset": asset, "reference_assets": copies})


@router.post("/vault/items/{vault_id}/track", response_model=Success[dict[str, bool]])
def track(vault_id: str, body: TrackRequest, request: Request):
    with request.app.state.db.write() as conn:
        approved_item(conn, vault_id)
        increment_counter(conn, vault_id, body.action)
    return ok({"ok": True})


@router.post("/style-presets/{preset_id}/use", response_model=Success[UsedPreset])
def use_preset(preset_id: str, body: PresetDestination, request: Request):
    state = request.app.state
    with ExitStack() as cleanup:
        with state.db.write() as conn:
            row = get_preset(conn, preset_id)
            _, copies = clone_files(conn, state.storage, body.project_id, None,
                                    reference_paths(state.storage, row), cleanup)
            conn.execute("UPDATE style_presets SET usage_count=usage_count+1 WHERE id=?", (preset_id,))
            preset = preset_dict(get_preset(conn, preset_id))
        cleanup.pop_all()
    return ok({"preset": preset, "reference_assets": copies})
