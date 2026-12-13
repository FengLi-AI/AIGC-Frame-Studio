import json
import sqlite3
from io import BytesIO

import pytest
from fastapi.testclient import TestClient
from PIL import Image

from app.db import SCHEMA
from app.main import create_app
from app.services import mock_runner
from test_vault_intake import API, MEMBER, generate, submit, upload_asset
from test_vault_review import DIRECTOR, data, review


def colored_png(color):
    output = BytesIO()
    Image.new("RGB", (27, 19), color).save(output, "PNG")
    return output.getvalue()


def test_remix_preset_and_reference_clone_outlive_both_canvas_projects(client, app, project_id, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    base, style = (colored_png(color) for color in ("silver", "brown"))
    ids = [upload_asset(client, project_id, raw)["id"] for raw in (base, style)]
    output = generate(client, project_id, "preset-clone", "white_model_render",
                      base_image_asset_id=ids[0], style_image_asset_id=ids[1], engine="commercial")
    original = client.get(output["url"]).content
    item = data(submit(client, output["id"], submission_type="template", preset_name="原木展厅"))
    other = {"X-Actor-Role": "member", "X-Actor-Name": "other"}
    root = f"{API}/vault/items/{item['id']}"
    import_url = root + "/import-to-project"
    remix = {"project_id": "creation_stream", "action": "remix"}
    assert client.get(item["url"], headers=other).status_code == 404
    assert client.get(item["url"], headers=MEMBER).content == original
    assert client.post(import_url, json=remix).status_code == 404
    approved = data(review(client, item["id"]))
    preset_id = approved["linked_preset_id"]
    assert client.delete(API + "/projects/" + project_id).is_success
    assert client.get(output["url"]).status_code == 404
    assert client.get(item["url"], headers=other).content == original

    dest = data(client.post(API + "/projects", json={"name": "另一个项目"}))["id"]
    copies = data(client.post(import_url, json={**remix, "project_id": dest}, headers=MEMBER))
    refs = copies["reference_assets"]
    assert [ref["role"] for ref in refs] == ["白模或线稿图", "风格参考图"]
    assets = [copies["asset"], *(ref["asset"] for ref in refs)]
    assert all(asset["project_id"] == dest for asset in assets)
    assert [client.get(asset["url"]).content for asset in assets] == [original, base, style]
    for action in ("import_canvas", "use_as_reference"):
        separate = data(client.post(import_url, json={"project_id": "creation_stream", "action": action}))
        assert separate["reference_assets"] == [] and separate["asset"]["project_id"] == "creation_stream"
        assert separate["asset"]["id"] not in (*ids, output["id"], copies["asset"]["id"])
    for action in ("download", "remix", "import_canvas"):
        assert client.post(root + "/track", json={"action": action}).is_success
    snapshot, = data(client.get(API + "/vault/items"))
    assert (snapshot["download_count"], snapshot["remix_count"], snapshot["import_count"]) == (1, 2, 3)
    assert (snapshot["canvas_count"], snapshot["reference_count"]) == (2, 1)
    assert data(client.get(root, headers=MEMBER)) == snapshot
    use = f"{API}/style-presets/{preset_id}/use"
    assert client.post(use, json={"project_id": project_id}).status_code == 404
    used = data(client.post(use, json={"project_id": "creation_stream"}, headers=MEMBER))
    assert used["preset"]["usage_count"] == 1
    only_ref, = used["reference_assets"]
    assert only_ref["role"] == "风格参考图" and only_ref["asset"]["project_id"] == "creation_stream"
    assert client.get(only_ref["asset"]["url"]).content == style
    assert client.delete(API + "/projects/" + dest).is_success
    for asset in assets:
        assert client.get(asset["url"]).status_code == 404
    assert client.get(used["preset"]["cover_url"]).content == original
    assert [client.get(ref["url"]).content for ref in approved["reference_assets"]] == [base, style]
    assert client.delete(root, headers=DIRECTOR).is_success
    assert client.get(root, headers=MEMBER).status_code == 404
    assert client.post(use, json={"project_id": "creation_stream"}).json()["error"]["code"] == "STYLE_PRESET_NOT_FOUND"
    assert client.get(item["url"]).status_code == 404
    assert client.get(only_ref["asset"]["url"]).content == style


def test_failed_clone_cleans_files_and_counters(client, project_id, app):
    public = data(client.post(API + "/vault/uploads", files={"file": ("picture.png", colored_png("red"))}))
    data(review(client, public["id"]))
    storage = app.state.storage
    with app.state.db.write() as conn:
        conn.execute("""CREATE TRIGGER fail_counter BEFORE UPDATE OF import_count ON vault_items
                        BEGIN SELECT RAISE(ABORT, 'test rollback'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="test rollback"):
        client.post(f"{API}/vault/items/{public['id']}/import-to-project",
                    json={"project_id": project_id, "action": "import_canvas"})
    assert not list((storage / "uploads").iterdir())
    assert data(client.get(f"{API}/projects/{project_id}/assets")) == []
    assert data(client.get(API + "/vault/items"))[0]["import_count"] == 0


def test_file_scope_reference_bounds_and_svg_content_type(client, app):
    main = colored_png("green")
    item = data(client.post(API + "/vault/uploads", files={"file": ("x.png", main)}))
    root = f"{API}/vault/items/{item['id']}"
    assert client.get(root + "/svg").status_code == 404
    assert client.get(root + "/refs/-1").status_code == client.get(root + "/refs/12").status_code == 404
    secret = app.state.storage / "private.txt"
    secret.write_text("outside-vault")
    escaped = app.state.storage / "vault/escape.png"
    escaped.symlink_to(secret)
    paths = ["/etc/passwd", "vault/../private.txt", "vault/escape.png"]
    with app.state.db.write() as conn:
        conn.execute("UPDATE vault_items SET reference_assets_json=? WHERE id=?",
                     (json.dumps([{"file_path": p, "role": "参考图"} for p in paths]), item["id"]))
    for index in range(len(paths)):
        response = client.get(f"{root}/refs/{index}")
        assert response.status_code == 404 and "outside-vault" not in response.text
    svg = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 10"><rect width="20" height="10"/></svg>'
    (app.state.storage / "vault/vector.svg").write_bytes(svg)
    with app.state.db.write() as conn:
        conn.execute("UPDATE vault_items SET svg_file_path=? WHERE id=?", ("vault/vector.svg", item["id"]))
    published = data(review(client, item["id"]))
    served = client.get(published["svg_url"])
    assert served.content == svg and served.headers["content-type"] == "image/svg+xml"
    assert "sandbox" in served.headers["content-security-policy"] and served.headers["x-content-type-options"] == "nosniff"


def test_old_database_adds_vault_without_erasing_personal_records(tmp_path):
    storage = tmp_path / "storage"
    storage.mkdir()
    raw = colored_png("white")
    (storage / "uploads").mkdir()
    (storage / "uploads/old.png").write_bytes(raw)
    with sqlite3.connect(storage / "app.db") as conn:
        conn.executescript(SCHEMA)
        conn.execute("""INSERT INTO projects (id,name,created_at,updated_at)
                        VALUES ('old','升级前的项目','2025-01-01','2025-01-01')""")
        conn.execute("""INSERT INTO assets (id,project_id,kind,file_path,width,height,mime_type,created_at)
                        VALUES ('old-image','old','upload','uploads/old.png',27,19,'image/png','2025-01-01')""")
    with TestClient(create_app(storage)) as before:
        assert data(before.get(API + "/projects"))[0]["name"] == "升级前的项目"
        assert before.get(API + "/assets/old-image/file").content == raw
        item = data(submit(before, "old-image"))
        data(review(before, item["id"]))
    with TestClient(create_app(storage)) as after:
        assert data(after.get(API + "/vault/items"))[0]["id"] == item["id"]
        assert after.get(item["url"]).content == raw
        with after.app.state.db.read() as conn:
            assert conn.execute("PRAGMA foreign_key_check").fetchall() == []
            assert {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE name IN ('vault_items','style_presets')")} == {
                "vault_items", "style_presets"}
