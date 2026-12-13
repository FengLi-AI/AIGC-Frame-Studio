import json
import sqlite3

import pytest
from fastapi.testclient import TestClient

from app.db import SCHEMA
from app.main import create_app
from app.services import mock_runner
from test_tasks import await_task, png

API = "/api/v1"
STREAM = "creation_stream"


def payload(project, request_id, template="free_create", **inputs):
    return {"project_id": project, "client_request_id": request_id, "template_id": template,
            "inputs": {"prompt": "展厅设计", "aspect_ratio": "3:4", "batch_size": 1, **inputs}}


def upload(client, project):
    response = client.post(API + "/assets/upload", data={"project_id": project, "kind": "upload"},
                           files={"file": ("reference.png", png(), "image/png")})
    assert response.is_success, response.text
    return response.json()["data"]


def submit(client, body):
    response = client.post(API + "/tasks", json=body)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded", task
    return task


def test_creation_accepts_uploads_and_tasks_without_opening_canvas(client, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    assert client.get(API + "/projects").json()["data"] == []
    assert client.get(API + "/creation/tasks").json()["data"] == []
    reference = upload(client, STREAM)
    first = submit(client, payload(STREAM, "first", reference_image_asset_ids=[reference["id"]]))
    assert first["parent_asset_id"] == reference["id"]
    second = submit(client, payload(STREAM, "second", "concept_generate"))
    # A canvas may use free_create, and the global space may use any template.
    canvas = client.post(API + "/projects", json={"name": "项目一", "kind": "canvas"}).json()["data"]
    assert canvas["kind"] == "canvas"
    canvas_task = submit(client, payload(canvas["id"], "canvas-free"))
    history = client.get(API + "/creation/tasks").json()["data"]
    assert history == [second, first]
    assert all(task["project_id"] == STREAM for task in history)
    assert client.get(f"{API}/projects/{canvas['id']}/tasks").json()["data"] == [canvas_task]
    assert [p["id"] for p in client.get(API + "/projects").json()["data"]] == [canvas["id"]]
    outputs = {asset["id"] for task in history for asset in task["output_assets"]}
    stream_assets = client.get(f"{API}/projects/{STREAM}/assets").json()["data"]
    assert {a["id"] for a in stream_assets} == {reference["id"], *outputs}
    assert all(client.get(a["url"]).is_success for a in stream_assets)
    cross_project = client.post(API + "/tasks", json=payload(canvas["id"], "foreign-ref",
                                                            reference_image_asset_ids=[reference["id"]]))
    assert cross_project.status_code == 422
    assert client.delete(f"{API}/projects/{canvas['id']}").is_success
    assert client.get(API + "/creation/tasks").json()["data"] == history


def test_system_project_rejects_project_and_canvas_mutations(client, app):
    url = f"{API}/projects/{STREAM}"
    for result in (
        client.patch(url, json={"name": "改名"}),
        client.delete(url),
        client.get(url + "/canvas"),
        client.put(url + "/canvas", json={"expected_revision": 0, "viewport": {}, "nodes": [], "edges": []}),
    ):
        assert result.status_code == 409
        assert result.json()["error"]["code"] == "CREATION_STREAM_IS_NOT_CANVAS"
    assert client.post(API + "/projects", json={"kind": STREAM, "name": "伪造"}).status_code == 422
    app.state.db.initialize()
    with app.state.db.read() as conn:
        rows = conn.execute("SELECT id FROM projects WHERE kind='creation_stream'").fetchall()
        assert [r["id"] for r in rows] == [STREAM]
        assert conn.execute("SELECT COUNT(*) FROM canvas_states WHERE project_id=?", (STREAM,)).fetchone()[0] == 0


@pytest.mark.parametrize("mode", ["mock", "live"])
def test_request_id_collision_never_returns_another_spaces_task(client, project_id, monkeypatch, mode):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    original = submit(client, payload(STREAM, "same-key", prompt="独立创作私有图片"))
    if mode == "live":
        assert client.put(API + "/settings", json={"mock_mode": False}).is_success
    response = client.post(API + "/tasks", json=payload(project_id, "same-key"))
    assert response.status_code == 409 and response.json()["error"]["code"] == "REQUEST_ID_PROJECT_CONFLICT"
    assert original["id"] not in response.text and "独立创作私有图片" not in response.text
    assert client.post(API + "/tasks", json=payload(STREAM, "same-key")).json()["data"] == original
    assert client.get(f"{API}/projects/{project_id}/tasks").json()["data"] == []


def test_upgrade_retains_legacy_task_assets_and_canvas_on_repeated_start(tmp_path):
    storage = tmp_path / "storage"
    uploads = storage / "uploads"
    uploads.mkdir(parents=True)
    (uploads / "legacy.png").write_bytes(png())
    # Original projects schema, plus one real canvas containing a prior free_create.
    with sqlite3.connect(storage / "app.db") as db:
        db.execute("""CREATE TABLE projects (id TEXT PRIMARY KEY, name TEXT NOT NULL,
                      description TEXT NOT NULL DEFAULT '', cover_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
                      created_at TEXT NOT NULL, updated_at TEXT NOT NULL)""")
        db.executescript(SCHEMA)
        db.execute("INSERT INTO projects VALUES ('proj_old','旧画布','说明','asset_old','2026-12-07','2026-12-07')")
        db.execute("""INSERT INTO templates (id,name,category,description,ui_schema_json,builtin_routing)
                      VALUES ('free_create','自由创作','graphic','','{"fields":[]}',0)""")
        db.execute("""INSERT INTO tasks (id,client_request_id,project_id,template_id,params_json,execution_mode,binding_json,
                      phase,status,progress,created_at,updated_at) VALUES
                      ('task_old','previous-req','proj_old','free_create','{}','mock','{}','done','succeeded',100,'2026','2026')""")
        db.execute("""INSERT INTO assets (id,project_id,kind,file_path,width,height,mime_type,created_at)
                      VALUES ('asset_old','proj_old','upload','uploads/legacy.png',32,24,'image/png','2026')""")
        db.execute("INSERT INTO canvas_states VALUES ('proj_old',2,'{}',?,'[]','2026')",
                   (json.dumps([{"id": "node_old", "asset_id": "asset_old"}]),))
    for _ in range(2):
        app = create_app(storage)
        with TestClient(app) as client:
            p = client.get(API + "/projects").json()["data"]
            assert [(r["id"], r["kind"], r["cover_asset_id"]) for r in p] == [("proj_old", "canvas", "asset_old")]
            assert client.get(API + "/creation/tasks").json()["data"] == []
            assert client.get(API + "/projects/proj_old/tasks").json()["data"][0]["id"] == "task_old"
            assert client.get(API + "/projects/proj_old/canvas").json()["data"]["nodes"][0]["asset_id"] == "asset_old"
            assert client.get(API + "/assets/asset_old/file").content == png()
            with app.state.db.read() as conn:
                assert not conn.execute("PRAGMA foreign_key_check").fetchall()
                assert conn.execute("SELECT COUNT(*) FROM projects WHERE id=?", (STREAM,)).fetchone()[0] == 1
