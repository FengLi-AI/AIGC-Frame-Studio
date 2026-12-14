import logging
from pathlib import Path
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field

from app.agent.files import enqueue_cleanup
from app.common import ApiError, new_id, now, ok, require_canvas_project
from app.responses import Success, Project, ResourceId
from app.services.cli_choices import LIMIT, candidate_path


router = APIRouter(tags=["项目"])
logger = logging.getLogger(__name__)

PROJECT_QUERY = """
    SELECT p.*,
        COALESCE(p.cover_asset_id, (
            SELECT id FROM assets
            WHERE project_id = p.id AND kind IN ('upload', 'output')
            ORDER BY created_at DESC, rowid DESC LIMIT 1
        )) AS display_asset_id,
        (SELECT COUNT(*) FROM assets
         WHERE project_id = p.id AND kind IN ('upload', 'output')) AS image_count
    FROM projects AS p
"""


class ProjectCreate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str = Field(min_length=1)
    description: str = ""
    kind: Literal["canvas"] = "canvas"


class ProjectUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)
    name: str | None = Field(default=None, min_length=1)
    description: str | None = None
    cover_asset_id: str | None = None


def project_dict(row):
    data = dict(row)
    cover_id = data.pop("display_asset_id")
    data["cover_url"] = f"/api/v1/assets/{cover_id}/file" if cover_id else None
    return data


def cleanup_deleted_files(db, storage: Path):
    # The queue is committed with the project deletion. A crash or locked file
    # leaves only cleanup work; the next startup can safely repeat each unlink.
    with db.read() as conn:
        pending = conn.execute("SELECT file_path FROM pending_file_deletes").fetchall()
    allowed_roots = (storage / "uploads", storage / "masks", storage / "outputs", storage / "agent_files")
    for row in pending:
        relative = row["file_path"]
        try:
            target = storage / relative
            parent = target.parent.resolve()
            if not any(parent.is_relative_to(root) for root in allowed_roots):
                logger.error("拒绝清理素材目录外的文件")
                continue
            target.unlink(missing_ok=True)
        except OSError:
            logger.warning("项目文件暂时无法清理，将在下次启动时重试", exc_info=True)
            continue
        with db.write() as conn:
            conn.execute("DELETE FROM pending_file_deletes WHERE file_path = ?", (relative,))


@router.get("/projects", response_model=Success[list[Project]])
def list_projects(request: Request):
    with request.app.state.db.read() as conn:
        rows = conn.execute(PROJECT_QUERY + " WHERE p.kind = 'canvas' ORDER BY p.updated_at DESC, p.rowid DESC").fetchall()
    return ok([project_dict(row) for row in rows])


@router.post("/projects", response_model=Success[Project])
def create_project(body: ProjectCreate, request: Request):
    project_id = new_id("proj")
    timestamp = now()
    with request.app.state.db.write() as conn:
        conn.execute(
            "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (project_id, body.name, body.description, timestamp, timestamp),
        )
        row = conn.execute(PROJECT_QUERY + " WHERE p.id = ?", (project_id,)).fetchone()
    return ok(project_dict(row))


@router.patch("/projects/{project_id}", response_model=Success[Project])
def update_project(project_id: str, body: ProjectUpdate, request: Request):
    changes = body.model_dump(exclude_unset=True)
    if not changes or any(changes.get(key, "") is None for key in ("name", "description")):
        raise ApiError(422, "INVALID_PROJECT_UPDATE", "请提供要更新的项目信息，名称和描述不能为 null")
    with request.app.state.db.write() as conn:
        require_canvas_project(conn, project_id)
        if (cover_id := changes.get("cover_asset_id")) is not None:
            cover = conn.execute(
                "SELECT id FROM assets WHERE id = ? AND project_id = ? AND kind != 'mask'",
                (cover_id, project_id),
            ).fetchone()
            if cover is None:
                raise ApiError(422, "INVALID_PROJECT_COVER", "请选择当前项目中的原图或成图作为封面")
        changes["updated_at"] = now()
        # ProjectUpdate restricts column names to the explicitly declared fields.
        assignments = ", ".join(f"{key} = ?" for key in changes)
        conn.execute(f"UPDATE projects SET {assignments} WHERE id = ?", (*changes.values(), project_id))
        row = conn.execute(PROJECT_QUERY + " WHERE p.id = ?", (project_id,)).fetchone()
    return ok(project_dict(row))


@router.delete("/projects/{project_id}", response_model=Success[ResourceId])
def delete_project(project_id: str, request: Request):
    state = request.app.state
    with state.db.write() as conn:
        require_canvas_project(conn, project_id)
        if project_id in state.agent_busy:
            raise ApiError(409, "AGENT_BUSY", "设计助手正在回复，请稍后删除项目。")
        active = conn.execute(
            "SELECT 1 FROM tasks WHERE project_id = ? AND status IN ('queued', 'running') LIMIT 1",
            (project_id,),
        ).fetchone()
        if active:
            raise ApiError(409, "PROJECT_HAS_ACTIVE_TASKS", "项目内仍有生成任务，请在任务结束后删除")
        conn.execute(
            """INSERT OR IGNORE INTO pending_file_deletes (file_path)
               SELECT file_path FROM assets WHERE project_id = ?""",
            (project_id,),
        )
        for task in conn.execute("SELECT id FROM tasks WHERE project_id=? AND phase='cli_choices'", (project_id,)):
            for i in range(LIMIT):
                relative = candidate_path(state.storage, task["id"], i).relative_to(state.storage)
                conn.execute("INSERT OR IGNORE INTO pending_file_deletes(file_path) VALUES (?)", (str(relative),))
        enqueue_cleanup(conn, project_id)
        conn.execute("DELETE FROM projects WHERE id = ?", (project_id,))
    cleanup_deleted_files(state.db, state.storage)
    return ok({"id": project_id})
