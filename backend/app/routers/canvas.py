import json
from typing import Any

from fastapi import APIRouter, Request
from pydantic import BaseModel, Field

from app.common import ApiError, now, ok, require_canvas_project
from app.responses import Success, Canvas


router = APIRouter(tags=["画布"])


class CanvasUpdate(BaseModel):
    expected_revision: int = Field(ge=0)
    viewport: dict[str, Any]
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]


def canvas_data(conn, project_id: str):
    row = conn.execute("SELECT * FROM canvas_states WHERE project_id = ?", (project_id,)).fetchone()
    if row is None:
        return {
            "project_id": project_id, "revision": 0,
            "viewport": {"x": 0, "y": 0, "zoom": 1}, "nodes": [], "edges": [],
        }
    return {
        "project_id": project_id, "revision": row["revision"], "viewport": json.loads(row["viewport_json"]),
        "nodes": json.loads(row["nodes_json"]), "edges": json.loads(row["edges_json"]),
    }


@router.get("/projects/{project_id}/canvas", response_model=Success[Canvas])
def get_canvas(project_id: str, request: Request):
    with request.app.state.db.read() as conn:
        require_canvas_project(conn, project_id)
        return ok(canvas_data(conn, project_id))


@router.put("/projects/{project_id}/canvas", response_model=Success[Canvas])
def put_canvas(project_id: str, body: CanvasUpdate, request: Request):
    with request.app.state.db.write() as conn:
        require_canvas_project(conn, project_id)
        current = canvas_data(conn, project_id)
        if body.expected_revision != current["revision"]:
            raise ApiError(409, "CANVAS_REVISION_CONFLICT", "画布已有新版本，请重新加载后再保存")
        if (current["nodes"] or current["edges"]) and not body.nodes:
            raise ApiError(409, "EMPTY_CANVAS_OVERWRITE", "已拦截用空画布覆盖已有内容")
        revision = current["revision"] + 1
        try:
            fields = [
                json.dumps(field, ensure_ascii=False, allow_nan=False)
                for field in (body.viewport, body.nodes, body.edges)
            ]
        except ValueError as exc:
            raise ApiError(422, "INVALID_CANVAS", "画布中含有无效数值") from exc
        timestamp = now()
        conn.execute(
            """INSERT INTO canvas_states (project_id, revision, viewport_json, nodes_json, edges_json, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(project_id) DO UPDATE SET revision = excluded.revision,
                   viewport_json = excluded.viewport_json, nodes_json = excluded.nodes_json,
                   edges_json = excluded.edges_json, updated_at = excluded.updated_at""",
            (project_id, revision, *fields, timestamp),
        )
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (timestamp, project_id))
    return ok({
        "project_id": project_id, "revision": revision, "viewport": body.viewport,
        "nodes": body.nodes, "edges": body.edges,
    })
