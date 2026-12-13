"""Shared persistence and public representations for the team vault."""
import json
from pathlib import Path
from typing import Any, Literal

from pydantic import BaseModel

from app.common import ApiError
from app.models import Identifier, StrictModel
from app.responses import Asset


VAULT_SCHEMA = """
CREATE TABLE IF NOT EXISTS vault_items (
    id TEXT PRIMARY KEY,
    source_type TEXT NOT NULL CHECK(source_type IN ('generated','template_sync','local_upload')),
    submission_type TEXT NOT NULL DEFAULT 'asset' CHECK(submission_type IN ('asset','template')),
    preset_name TEXT, linked_preset_id TEXT REFERENCES style_presets(id),
    source_asset_id TEXT, local_asset_id TEXT, source_project_id TEXT,
    file_path TEXT NOT NULL, svg_file_path TEXT, width INTEGER NOT NULL, height INTEGER NOT NULL,
    mime_type TEXT NOT NULL, asset_format TEXT NOT NULL,
    prompt TEXT, reference_assets_json TEXT NOT NULL DEFAULT '[]', engine_label TEXT,
    template_id TEXT, model_id TEXT, params_json TEXT NOT NULL DEFAULT '{}',
    direction TEXT NOT NULL CHECK(direction IN ('spatial','graphic')), sub_category TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]', ai_classified INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','rejected','archived')),
    applicant_name TEXT NOT NULL, reviewer_name TEXT, reject_reason TEXT,
    remix_count INTEGER NOT NULL DEFAULT 0, import_count INTEGER NOT NULL DEFAULT 0,
    canvas_count INTEGER NOT NULL DEFAULT 0, reference_count INTEGER NOT NULL DEFAULT 0,
    download_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, reviewed_at TEXT
);
CREATE TABLE IF NOT EXISTS style_presets (
    id TEXT PRIMARY KEY, vault_item_id TEXT NOT NULL UNIQUE REFERENCES vault_items(id),
    name TEXT NOT NULL, base_template_id TEXT NOT NULL, cover_file_path TEXT NOT NULL,
    prompt TEXT NOT NULL DEFAULT '', reference_assets_json TEXT NOT NULL DEFAULT '[]',
    params_json TEXT NOT NULL DEFAULT '{}', direction TEXT NOT NULL, sub_category TEXT NOT NULL,
    tags_json TEXT NOT NULL, usage_count INTEGER NOT NULL DEFAULT 0, creator_name TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('active','archived')), created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS vault_project_sources ON vault_items(source_project_id,source_asset_id);
CREATE INDEX IF NOT EXISTS vault_status_created ON vault_items(status,created_at);
"""


def migrate_vault_sources(conn):
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(vault_items)")}
    # import_count remains the v2.0 aggregate. Its historical split is unknowable.
    for name in ("canvas_count", "reference_count"):
        if name not in columns:
            conn.execute(f"ALTER TABLE vault_items ADD COLUMN {name} INTEGER NOT NULL DEFAULT 0")
    if "local_asset_id" not in columns:
        conn.execute("ALTER TABLE vault_items ADD COLUMN local_asset_id TEXT")
        conn.execute("""UPDATE vault_items SET local_asset_id=source_asset_id, source_asset_id=NULL
                        WHERE source_type='local_upload' AND source_asset_id IS NOT NULL""")
        conn.execute("DROP INDEX IF EXISTS vault_live_source_type")
    conn.execute("""CREATE UNIQUE INDEX IF NOT EXISTS vault_live_origin_type
                    ON vault_items(COALESCE(source_asset_id, local_asset_id), submission_type)
                    WHERE status IN ('pending','approved')""")


class VaultReference(BaseModel):
    field: str | None = None
    index: int
    url: str
    role: str


class VaultItem(BaseModel):
    id: str
    source_type: Literal["generated", "template_sync", "local_upload"]
    submission_type: Literal["asset", "template"]
    preset_name: str | None
    linked_preset_id: str | None
    source_asset_id: str | None
    source_project_id: str | None = None
    url: str
    svg_url: str | None
    width: int
    height: int
    mime_type: str
    asset_format: str
    prompt: str | None
    reference_assets: list[VaultReference]
    engine_label: str | None
    template_id: str | None
    model_id: str | None
    params: dict[str, Any]
    direction: Literal["spatial", "graphic"]
    sub_category: str
    tags: list[str]
    ai_classified: bool
    status: Literal["pending", "approved", "rejected", "archived"]
    applicant_name: str
    reviewer_name: str | None
    reject_reason: str | None
    remix_count: int
    import_count: int
    canvas_count: int = 0
    reference_count: int = 0
    download_count: int
    created_at: str
    reviewed_at: str | None


class StylePreset(BaseModel):
    id: str
    vault_item_id: str
    name: str
    base_template_id: str
    cover_url: str
    prompt: str
    reference_assets: list[VaultReference]
    params: dict[str, Any]
    direction: Literal["spatial", "graphic"]
    sub_category: str
    tags: list[str]
    usage_count: int
    creator_name: str
    created_at: str


class PresetDestination(StrictModel):
    project_id: Identifier


class ImportDestination(PresetDestination):
    action: Literal["import_canvas", "remix", "use_as_reference"]


class ImportedReference(BaseModel):
    field: str | None = None
    role: str
    asset: Asset


class ImportedItem(BaseModel):
    asset: Asset
    reference_assets: list[ImportedReference]


class UsedPreset(BaseModel):
    preset: StylePreset
    reference_assets: list[ImportedReference]


def _recipe(row, vault_id):
    base = f"/api/v1/vault/items/{vault_id}/refs"
    refs = []
    for index, ref in enumerate(json.loads(row["reference_assets_json"])):
        index = ref.get("vault_index", index)
        refs.append({"index": index, "role": ref["role"], "field": ref.get("field"), "url": f"{base}/{index}"})
    return dict(reference_assets=refs, params=json.loads(row["params_json"]), tags=json.loads(row["tags_json"]))


def vault_dict(row):
    public = {key: row[key] for key in VaultItem.model_fields if key in row.keys()}
    base = f"/api/v1/vault/items/{row['id']}"
    return {**public, **_recipe(row, row["id"]), "url": base + "/file",
            "svg_url": base + "/svg" if row["svg_file_path"] else None, "ai_classified": bool(row["ai_classified"])}


def preset_dict(row):
    public = {key: row[key] for key in StylePreset.model_fields if key in row.keys()}
    return {**public, **_recipe(row, row["vault_item_id"]),
            "cover_url": f"/api/v1/vault/items/{row['vault_item_id']}/file"}


def get_vault(conn, vault_id):
    row = conn.execute("SELECT * FROM vault_items WHERE id=?", (vault_id,)).fetchone()
    if row is None:
        raise ApiError(404, "VAULT_ITEM_NOT_FOUND", "找不到这条资产库记录。")
    return row


def get_preset(conn, preset_id):
    row = conn.execute("SELECT * FROM style_presets WHERE id=? AND status='active'", (preset_id,)).fetchone()
    if row is None:
        raise ApiError(404, "STYLE_PRESET_NOT_FOUND", "风格模板不存在或已下架。")
    return row


def vault_path(storage: Path, relative: str) -> Path:
    root = storage / "vault"
    if relative and not Path(relative).is_absolute():
        path = (storage / relative).resolve()
        if path.is_relative_to(root) and path.is_file():
            return path
    raise ApiError(404, "VAULT_ITEM_NOT_FOUND", "找不到公共库图片文件。")
