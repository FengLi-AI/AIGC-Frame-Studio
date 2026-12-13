"""Team gallery queries, director reviews, and publication of reusable style presets."""

import json
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Query, Request
from pydantic import BaseModel, StringConstraints, field_validator

from app.actor import get_actor, require_director
from app.common import ApiError, CREATION_STREAM_ID, new_id, now, ok
from app.models import Identifier, StrictModel
from app.responses import ResourceId, Success
from app.services import vault_classifier
from app.vault_store import StylePreset, VaultItem, get_preset, get_vault, preset_dict, vault_dict, vault_path

router = APIRouter(tags=["团队资产库与风格模板"])
DIRECTORS = [Depends(require_director)]
Direction = Literal["spatial", "graphic"]
PresetName = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=60)]


class Review(StrictModel):
    action: Literal["approve", "reject"]
    preset_name: PresetName | None = None
    direction: Direction | None = None
    sub_category: str | None = None
    tags: list[str] | None = None
    reject_reason: str | None = None

    @field_validator("tags")
    @classmethod
    def validate_tags(cls, tags):
        return vault_classifier.validate_tags(tags) if tags is not None else None


class ReviewQueue(BaseModel):
    pending_count: int
    items: list[VaultItem]


class SubmissionStatus(BaseModel):
    vault_id: str
    status: Literal["pending", "approved", "rejected", "archived"]
    submission_type: Literal["template", "asset"]
    preset_name: str | None
    linked_preset_id: str | None


def project_statuses(db, project_id, stream_assets=None):
    # All installations use the same creation_stream ID but own different source assets.
    condition = ""
    params = [project_id]
    if project_id == CREATION_STREAM_ID:
        if stream_assets is None:
            condition = "AND COALESCE(source_asset_id, local_asset_id) IN (SELECT id FROM assets WHERE project_id=?)"
            params.append(project_id)
        else:
            condition = "AND COALESCE(source_asset_id, local_asset_id) IN (SELECT value FROM json_each(?))"
            params.append(json.dumps(stream_assets))
    with db.read() as conn:
        rows = conn.execute(f"""
            SELECT COALESCE(source_asset_id, local_asset_id) AS asset_id,
                   id AS vault_id, status, submission_type, preset_name, linked_preset_id
            FROM vault_items WHERE source_project_id=? AND COALESCE(source_asset_id, local_asset_id) IS NOT NULL {condition}
            ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, created_at DESC, rowid DESC
        """, params)
        result = {}
        for row in rows:
            data = dict(row)
            result.setdefault(data.pop("asset_id"), data)
    return result


@router.get("/vault/statuses", response_model=Success[dict[str, SubmissionStatus]])
def statuses(project_id: Identifier, request: Request):
    return ok(project_statuses(request.app.state.db, project_id))


@router.get("/vault/items", response_model=Success[list[VaultItem]])
def list_items(request: Request, direction: Direction | None = None, sub_category: str | None = None,
               source_type: Literal["generated", "template_sync", "local_upload"] | None = None,
               q: str = "", sort: Literal["latest", "most_remixed", "most_downloaded"] = "latest",
               limit: int = Query(40, ge=1, le=2**63 - 1), offset: int = Query(0, ge=0, le=2**63 - 1)):
    where = ["status = 'approved'"]
    values = []
    for column, value in (("direction", direction), ("sub_category", sub_category), ("source_type", source_type)):
        if value is not None:
            where.append(f"{column} = ?")
            values.append(value)
    if q.strip():
        # instr treats literal percent and underscore characters as part of a search phrase.
        columns = ("prompt", "preset_name", "tags_json", "sub_category", "direction", "engine_label", "applicant_name")
        where.append("(" + " OR ".join(f"instr(lower({column}), lower(?)) > 0" for column in columns) + ")")
        values.extend([q.strip()] * len(columns))
    order = {"latest": "", "most_remixed": "remix_count DESC, ", "most_downloaded": "download_count DESC, "}[sort]
    with request.app.state.db.read() as conn:
        rows = conn.execute(f"SELECT * FROM vault_items WHERE {' AND '.join(where)} "
                            f"ORDER BY {order}reviewed_at DESC, rowid DESC LIMIT ? OFFSET ?", (*values, limit, offset))
        return ok([vault_dict(row) for row in rows])


@router.get("/vault/submissions", dependencies=DIRECTORS, response_model=Success[ReviewQueue])
def list_submissions(request: Request, status: Literal["pending", "approved", "rejected", "all"] = "pending",
                     submission_type: Literal["asset", "template", "all"] = "all"):
    with request.app.state.db.read() as conn:
        pending = conn.execute("SELECT COUNT(*) FROM vault_items WHERE status='pending'").fetchone()[0]
        rows = conn.execute("""SELECT * FROM vault_items WHERE (?='all' OR status=?)
                               AND (?='all' OR submission_type=?) ORDER BY created_at DESC, rowid DESC""",
                            (status, status, submission_type, submission_type))
        return ok({"pending_count": pending, "items": [vault_dict(row) for row in rows]})


def publish_preset(conn, row, name, direction, category, tags_json, stamp):
    preset_id = new_id("preset")
    style_refs = [dict(ref, vault_index=index) for index, ref in enumerate(json.loads(row["reference_assets_json"]))
                  if ref.get("field") not in ("base_image", "mask_image")]
    conn.execute("""INSERT INTO style_presets (id, vault_item_id, name, base_template_id, cover_file_path, prompt,
                        reference_assets_json, params_json, direction, sub_category, tags_json, usage_count,
                        creator_name, status, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,0,?,'active',?)""",
                 (preset_id, row["id"], name, row["template_id"], row["file_path"], row["prompt"] or "",
                  json.dumps(style_refs, ensure_ascii=False), row["params_json"], direction, category,
                  tags_json, row["applicant_name"], stamp))

    # An approved asset stays public while a separate template application is pending.
    # Once approved the template occupies the single gallery spot and inherits its activity.
    prior = conn.execute("""SELECT * FROM vault_items WHERE source_asset_id=? AND submission_type='asset'
                            AND status='approved'""", (row["source_asset_id"],)).fetchone()
    if prior:
        conn.execute("UPDATE vault_items SET status='archived' WHERE id=?", (prior["id"],))
        conn.execute("""UPDATE vault_items SET remix_count=remix_count+?, import_count=import_count+?,
                        download_count=download_count+? WHERE id=?""",
                     (prior["remix_count"], prior["import_count"], prior["download_count"], row["id"]))
    return preset_id


@router.post("/vault/submissions/{vault_id}/review", dependencies=DIRECTORS, response_model=Success[VaultItem])
def review(vault_id: str, body: Review, request: Request):
    with request.app.state.db.write() as conn:
        row = get_vault(conn, vault_id)
        if row["status"] != "pending":
            raise ApiError(409, "VAULT_ALREADY_REVIEWED", "这条申请已处理，请刷新审批列表。")
        direction = body.direction if body.direction is not None else row["direction"]
        category = body.sub_category if body.sub_category is not None else row["sub_category"]
        if category not in vault_classifier.CATEGORIES[direction]:
            raise ApiError(422, "INVALID_REQUEST", "请选择与设计方向对应的二级分类。")
        tags_json = json.dumps(body.tags, ensure_ascii=False) if body.tags is not None else row["tags_json"]
        name = (body.preset_name or row["preset_name"]) if row["submission_type"] == "template" else None
        approved = body.action == "approve"
        stamp = now()
        preset_id = None
        source = row["source_type"]
        if approved and row["submission_type"] == "template":
            preset_id = publish_preset(conn, row, name, direction, category, tags_json, stamp)
            source = "template_sync"
        conn.execute("""UPDATE vault_items SET status=?, preset_name=?, source_type=?, linked_preset_id=?,
                        direction=?, sub_category=?, tags_json=?, reviewer_name=?, reject_reason=?, reviewed_at=?
                        WHERE id=?""",
                     ("approved" if approved else "rejected", name, source, preset_id, direction, category, tags_json,
                      get_actor(request).name, None if approved else body.reject_reason, stamp, vault_id))
        return ok(vault_dict(get_vault(conn, vault_id)))


@router.post("/vault/submissions/{vault_id}/reclassify", dependencies=DIRECTORS, response_model=Success[VaultItem])
async def reclassify(vault_id: str, request: Request):
    state = request.app.state
    with state.db.read() as conn:
        snapshot = get_vault(conn, vault_id)
    path = vault_path(state.storage, snapshot["file_path"])
    result = await vault_classifier.classify(state.db, path, prompt=snapshot["prompt"], template_id=snapshot["template_id"])
    tags_json = json.dumps(result["tags"], ensure_ascii=False)
    with state.db.write() as conn:
        row = get_vault(conn, vault_id)
        # Classification may take seconds. Preserve a reviewer's edits made during that request.
        observed = ("status", "reviewed_at", "direction", "sub_category", "tags_json", "ai_classified")
        if any(snapshot[key] != row[key] for key in observed):
            raise ApiError(409, "VAULT_ALREADY_REVIEWED", "这条申请已更新，请刷新后再试。")
        conn.execute("""UPDATE vault_items SET direction=?, sub_category=?, tags_json=?, ai_classified=?
                        WHERE id=?""", (result["direction"], result["sub_category"], tags_json,
                                        result["ai_classified"], vault_id))
        if row["linked_preset_id"]:
            conn.execute("UPDATE style_presets SET direction=?,sub_category=?,tags_json=? WHERE id=?",
                         (result["direction"], result["sub_category"], tags_json, row["linked_preset_id"]))
        return ok(vault_dict(get_vault(conn, vault_id)))


@router.delete("/vault/items/{vault_id}", dependencies=DIRECTORS, response_model=Success[ResourceId])
def archive_item(vault_id: str, request: Request):
    with request.app.state.db.write() as conn:
        row = get_vault(conn, vault_id)
        if row["status"] != "approved":
            raise ApiError(404, "VAULT_ITEM_NOT_FOUND", "找不到已上架的资产。")
        conn.execute("UPDATE vault_items SET status='archived' WHERE id=?", (vault_id,))
        if row["linked_preset_id"]:
            conn.execute("UPDATE style_presets SET status='archived' WHERE id=?", (row["linked_preset_id"],))
    return ok({"id": vault_id})


@router.get("/style-presets", response_model=Success[list[StylePreset]])
def list_presets(request: Request, sort: Literal["latest", "popular"] = "latest"):
    order = "usage_count DESC, " if sort == "popular" else ""
    with request.app.state.db.read() as conn:
        rows = conn.execute("SELECT * FROM style_presets WHERE status='active' "
                            f"ORDER BY {order}created_at DESC, rowid DESC")
        return ok([preset_dict(row) for row in rows])


@router.delete("/style-presets/{preset_id}", dependencies=DIRECTORS, response_model=Success[ResourceId])
def archive_preset(preset_id: str, request: Request):
    with request.app.state.db.write() as conn:
        get_preset(conn, preset_id)
        conn.execute("UPDATE style_presets SET status='archived' WHERE id=?", (preset_id,))
    return ok({"id": preset_id})
