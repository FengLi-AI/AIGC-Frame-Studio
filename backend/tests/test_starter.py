"""A clone works offline. Deleted examples must never come back on restart."""

import hashlib
import io

from fastapi.testclient import TestClient
from PIL import Image

from app import starter
from app.main import create_app

API = "/api/v1"


def _images(client, path):
    response = client.get(path)
    assert response.status_code == 200, path
    with Image.open(io.BytesIO(response.content)) as image:
        image.load()
        assert not ({"workflow", "prompt", "comment"} & image.info.keys())
        return image.size


def test_new_workspace_has_editable_examples(tmp_path, monkeypatch):
    monkeypatch.delenv("AIGC_SEED_EXAMPLES")
    library = list((starter.CATALOG / "images").iterdir())
    checksums = {p: hashlib.sha256(p.read_bytes()).digest() for p in library}
    assert len(checksums) == 19
    with TestClient(create_app(tmp_path)) as browser:
        def get(path):
            response = browser.get(API + path)
            assert response.status_code == 200, response.text
            return response.json()["data"]

        assert get("/creation/tasks") == []
        assert get("/settings")["mock_mode"] and get("/settings")["api_key"] == ""
        boards = get("/projects")
        assert [b["image_count"] for b in boards] == [3, 4, 2, 5]
        items = get("/vault/items")
        assert len(items) == 11 and len(get("/style-presets")) == 4
        for row in items:
            assert row["status"] == "approved" and not row["source_project_id"]
            assert _images(browser, row["url"]) == (row["width"], row["height"])
            for ref in row["reference_assets"]:
                _images(browser, ref["url"])
        for board in boards:
            file = "/projects/" + board["id"]
            canvas = get(file + "/canvas")
            images = {im["id"]: im for im in get(file + "/assets")}
            assert len(images) == board["image_count"] and len(canvas["edges"]) == 1
            assert _images(browser, board["cover_url"])
            nodes = {item["id"]: item for item in canvas["nodes"]}
            for node in nodes.values():
                asset = images[node["asset_id"]]
                assert _images(browser, node["url"]) == (asset["width"], asset["height"])
                if "origin_vault_id" in node:
                    assert get("/vault/items/" + node["origin_vault_id"])["status"] == "approved"
            for edge in canvas["edges"]:
                assert edge["source"] in nodes and edge["target"] in nodes
            task, = get(file + "/tasks")
            assert task["status"] == "succeeded" and task["remote_task_id"] is None
            assert task["source_node_id"] in nodes and task["parent_asset_id"] in images
            assert task["output_asset_ids"][0] in images
            body = {key: canvas[key] for key in ("viewport", "nodes", "edges")}
            body["expected_revision"] = canvas["revision"]
            assert browser.put(API + file + "/canvas", json=body).status_code == 200
        project = {"project_id": boards[0]["id"]}
        full = browser.post(API + "/vault/items/" + items[0]["id"] + "/import-to-project",
                            json=dict(project, action="remix")).json()["data"]
        assert len(full["reference_assets"]) == 2
        preset = browser.post(API + "/style-presets/" + items[0]["linked_preset_id"] + "/use",
                              json=project).json()["data"]
        assert len(preset["reference_assets"]) == 1
        assert browser.delete(API + "/projects/" + boards[0]["id"]).status_code == 200
        with browser.app.state.db.read() as conn:
            assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    with TestClient(create_app(tmp_path)) as browser:
        assert len(get("/projects")) == 3 and len(get("/vault/items")) == 11
        assert get("/vault/items")[0]["remix_count"] == 1
        assert _images(browser, items[0]["url"])
    assert all(hashlib.sha256(p.read_bytes()).digest() == digest for p, digest in checksums.items())


def test_first_run_opt_out_or_existing_workspace_stays_empty(tmp_path, monkeypatch):
    with TestClient(create_app(tmp_path)) as browser:
        assert browser.get(API + "/projects").json()["data"] == []
    monkeypatch.delenv("AIGC_SEED_EXAMPLES")
    with TestClient(create_app(tmp_path)) as browser:
        assert browser.get(API + "/projects").json()["data"] == []
        assert browser.get(API + "/vault/items").json()["data"] == []
        assert browser.get(API + "/style-presets").json()["data"] == []
