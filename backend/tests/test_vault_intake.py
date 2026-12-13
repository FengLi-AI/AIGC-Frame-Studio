import asyncio
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import sqlite3
from urllib.parse import quote

from PIL import Image
import pytest

from app.services import mock_runner, task_manager, vault_classifier
from app.db import Database
from test_free_create import image_bytes, seed_cli
from test_model_router import RecordedChannel, configure, live
from test_tasks import FakeProvider, await_task, png

API = "/api/v1"
MEMBER = {"X-Actor-Role": "member", "X-Actor-Name": quote("顾宁")}


def submit(client, asset_id, headers=MEMBER, **extra):
    return client.post(API + "/vault/submissions", headers=headers, json={"asset_id": asset_id, **extra})


def upload_asset(client, project, image=None):
    r = client.post(API + "/assets/upload", data={"project_id": project, "kind": "upload"},
                    files={"file": ("example.png", image or png(), "image/png")})
    assert r.is_success, r.text
    return r.json()["data"]


def generate(client, project, key, template, model_id=None, **inputs):
    r = client.post(API + "/tasks", json={"project_id": project, "client_request_id": key, "template_id": template, "model_id": model_id,
                    "inputs": {"prompt": "利用原木和柔和灯光，设计人文展厅", **inputs}})
    assert r.is_success, r.text
    task = await_task(client, r.json()["data"]["id"])
    assert task["status"] == "succeeded"
    return task["output_assets"][0]


def test_reference_upload_validates_content_and_classifies_only_valid_images(client, app):
    data = png()
    url = API + "/vault/uploads"
    r = client.post(url, headers=MEMBER, files={"file": ("../../asset.exe", data, "text/plain")})
    assert r.status_code == 200, r.text
    item = r.json()["data"]
    assert item["source_type"] == "local_upload" and item["source_asset_id"] is None
    assert item["applicant_name"] == "顾宁" and item["status"] == "pending"
    assert item["prompt"] is None and item["params"] == {} and item["reference_assets"] == []
    assert item["engine_label"] == "本地参考图" and item["asset_format"] == "transparent_png"
    assert item["ai_classified"] is False and 3 <= len(item["tags"]) <= 5
    assert client.get(item["url"]).content == data
    root = app.state.storage / "vault"
    saved = set(root.rglob("*"))
    invalid = client.post(url, files={"file": ("misleading.png", b"broken image", "image/png")})
    assert invalid.status_code == 422 and invalid.json()["error"]["code"] == "INVALID_IMAGE"
    assert set(root.rglob("*")) == saved

    rgb = BytesIO()
    Image.new("RGBA", (8, 4), (0, 0, 0, 255)).save(rgb, "PNG")
    second = client.post(url, files={"file": ("opaque.png", rgb.getvalue())}).json()["data"]
    assert second["asset_format"] == "png" and second["width"] == 8 and second["mime_type"] == "image/png"


def test_free_generation_and_personal_upload_are_asset_only(client, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    reference = upload_asset(client, "creation_stream")
    accent_bytes = image_bytes("orange")
    accent = upload_asset(client, "creation_stream", accent_bytes)
    out = generate(client, "creation_stream", "free", "free_create",
                   resolution="1K", input_image_asset_id=reference["id"],
                   reference_image_asset_ids=[accent["id"], reference["id"]])
    item = submit(client, out["id"]).json()["data"]
    assert item["source_type"] == "generated" and item["source_asset_id"] == out["id"]
    assert item["params"]["resolution"] == "1K" and "reference_image_asset_ids" not in item["params"]
    assert [r["role"] for r in item["reference_assets"]] == ["原图", "参考图"]
    assert [client.get(r["url"]).content for r in item["reference_assets"]] == [png(), accent_bytes]
    assert submit(client, out["id"]).json()["data"]["id"] == item["id"]
    personal = submit(client, reference["id"]).json()["data"]
    assert personal["source_type"] == "local_upload" and personal["prompt"] is None and personal["source_asset_id"] is None
    assert "local_asset_id" not in personal
    assert submit(client, reference["id"]).json()["data"]["id"] == personal["id"]
    statuses = client.get(API + "/vault/statuses", params={"project_id": "creation_stream"}).json()["data"]
    assert statuses[reference["id"]]["vault_id"] == personal["id"] and statuses[out["id"]]["vault_id"] == item["id"]
    for key in (reference["id"], out["id"]):
        response = submit(client, key, submission_type="template", preset_name="测试风格")
        assert response.status_code == 422 and response.json()["error"]["code"] == "TEMPLATE_WORKFLOW_REQUIRED"


def test_source_snapshot_preserves_recipe_and_refs_after_project_deletion(client, app, project_id, monkeypatch):
    provider = FakeProvider()
    monkeypatch.setattr(task_manager, "RunningHubClient", lambda *_: provider)
    assert client.put(API + "/settings", json={"mock_mode": False, "api_key": "offline-test-key"}).is_success
    reference_bytes = {"白模或线稿图": image_bytes("white"), "风格参考图": image_bytes("brown")}
    base, style = (upload_asset(client, project_id, raw) for raw in reference_bytes.values())
    image = generate(client, project_id, "spatial", "white_model_render",
                     base_image_asset_id=base["id"], style_image_asset_id=style["id"], engine="commercial")
    original = client.get(image["url"]).content
    item = submit(client, image["id"]).json()["data"]
    assert item["template_id"] == "white_model_render" and item["prompt"].startswith("利用原木")
    assert item["engine_label"] == "白模转效果图" and item["params"]["engine"] == "commercial"
    assert item["params"]["seed"] > 0 and provider.submissions[0][0] == "runninghub_workflow"
    assert set(item["params"]).isdisjoint({"prompt", "base_image_asset_id", "style_image_asset_id"})
    assert {r["role"] for r in item["reference_assets"]} == {"白模或线稿图", "风格参考图"}
    for invalid_name in ("  ", "长"*61):
        assert submit(client, image["id"], submission_type="template", preset_name=invalid_name).status_code == 422

    first = API + "/vault/submissions/" + item["id"] + "/review"
    assert client.post(first, json={"action": "approve"}).is_success
    assert client.delete(API + "/projects/" + project_id).is_success
    assert client.get(image["url"]).status_code == 404
    assert client.get(item["url"], headers=MEMBER).content == original
    for ref in item["reference_assets"]:
        assert client.get(ref["url"], headers=MEMBER).content == reference_bytes[ref["role"]]
    # An already-public item remains available while its template application is reviewed.
    proposed = submit(client, image["id"], submission_type="template", preset_name="原木空间")
    assert proposed.is_success, proposed.text
    pending = proposed.json()["data"]
    assert pending["id"] != item["id"] and pending["status"] == "pending"
    assert submit(client, image["id"], submission_type="template", preset_name="原木空间").json()["data"]["id"] == pending["id"]
    assert client.get(item["url"], headers=MEMBER).content == original


@pytest.mark.parametrize(("model_id", "name"), [("cli_codex", "GPT 生图（本机 Codex）"), ("relay", "relay")])
def test_model_override_on_workflow_form_is_attributed_to_actual_engine(client, app, project_id, monkeypatch, model_id, name):
    async def render(endpoint, inputs, refs, targets):
        for path in targets:
            path.write_bytes(png())
    seed_cli(app)
    configure(client, "relay")
    live(client)
    monkeypatch.setattr(task_manager, "generate_cli", render)
    monkeypatch.setattr(task_manager, "CommercialClient", RecordedChannel().connect)
    image = generate(client, project_id, "model-override", "concept_generate", model_id=model_id)
    template = submit(client, image["id"], submission_type="template", preset_name="CLI 产图")
    assert template.status_code == 422 and template.json()["error"]["code"] == "TEMPLATE_WORKFLOW_REQUIRED"
    item = submit(client, image["id"]).json()["data"]
    assert item["model_id"] == model_id and item["template_id"] is None
    assert item["engine_label"] == name


def test_promptless_workflow_keeps_only_applied_controls(client, project_id, monkeypatch):
    provider = FakeProvider()
    monkeypatch.setattr(task_manager, "RunningHubClient", lambda *_: provider)
    assert client.put(API + "/settings", json={"mock_mode": False, "api_key": "offline-test-key"}).is_success
    base = upload_asset(client, project_id)
    image = generate(client, project_id, "upscale", "image_refine_inpaint", base_image_asset_id=base["id"],
                     mode="upscale", new_resolution="3840", prompt="旧表单留下的无效指令")
    item = submit(client, image["id"], submission_type="template", preset_name="放大精修").json()["data"]
    assert item["prompt"] is None and item["params"]["new_resolution"] == 3840
    assert [entry["role"] for entry in item["reference_assets"]] == ["原图"]


def test_concurrent_idempotency_and_pending_template_upgrade(client, app, project_id, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    image = generate(client, project_id, "two-clicks", "concept_generate")
    original = vault_classifier.classify
    calls = []

    async def delayed(*args):
        calls.append(1)
        await asyncio.sleep(.02)
        return await original(*args)

    monkeypatch.setattr(vault_classifier, "classify", delayed)
    identities = ({**MEMBER, "X-Actor-Role": role, "X-Actor-Name": "actor-" + str(i)}
                  for i, role in enumerate(["member", "director", "admin", "member", "director"]))
    with ThreadPoolExecutor(max_workers=5) as pool:
        results = list(pool.map(lambda actor: submit(client, image["id"], headers=actor).json()["data"], identities))
    assert len(set(i["id"] for i in results)) == 1 and len(calls) == 1
    proposed = submit(client, image["id"], submission_type="template", preset_name="  人文科技  ").json()["data"]
    assert proposed["id"] == results[0]["id"] and proposed["preset_name"] == "人文科技"
    assert proposed["submission_type"] == "template" and len(calls) == 1
    assert submit(client, image["id"]).json()["data"] == proposed
    with app.state.db.read() as conn:
        assert conn.execute("SELECT count(*) FROM vault_items").fetchone()[0] == 1


def test_failed_vault_insert_rolls_back_copied_files(client, app):
    with app.state.db.write() as conn:
        conn.execute("""CREATE TRIGGER reject_intake BEFORE INSERT ON vault_items
                        BEGIN SELECT RAISE(ABORT, 'injected rollback'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="injected rollback"):
        client.post(API + "/vault/uploads", files={"file": ("reference.png", png())})
    assert not any(p.is_file() for p in (app.state.storage / "vault").rglob("*"))


def test_existing_svg_output_publishes_original_vector_bytes(client, app, project_id):
    vector = b'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 82 31"><path d="M2 2L30 20Z"/></svg>'
    source = app.state.storage / "outputs" / "existing.svg"
    source.write_bytes(vector)
    with app.state.db.write() as conn:
        conn.execute("""INSERT INTO assets (id,project_id,kind,file_path,width,height,mime_type,created_at)
                        VALUES ('vector-output',?, 'output','outputs/existing.svg',82,31,'image/svg+xml','now')""",
                     (project_id,))
    item = submit(client, "vector-output").json()["data"]
    assert (item["width"], item["height"], item["asset_format"], item["mime_type"]) == (82, 31, "svg", "image/svg+xml")
    review = client.post(API + "/vault/submissions/" + item["id"] + "/review", json={"action": "approve"})
    assert review.is_success
    source.unlink()
    for path in (item["url"], item["svg_url"]):
        response = client.get(path, headers=MEMBER)
        assert response.content == vector and response.headers["content-type"] == "image/svg+xml"
    assert client.post(API + "/vault/uploads", files={"file": ("sample.svg", vector)}).status_code == 422


def test_migrates_existing_public_upload_ids_without_losing_status_or_dedup(tmp_path):
    from app.vault_store import VAULT_SCHEMA

    db = Database(tmp_path / "old.db")
    with db.write() as conn:
        conn.executescript(VAULT_SCHEMA.replace("source_asset_id TEXT, local_asset_id TEXT,", "source_asset_id TEXT,"))
        conn.execute("""INSERT INTO vault_items
            (id,source_type,source_asset_id,source_project_id,file_path,width,height,mime_type,asset_format,direction,
             sub_category,status,applicant_name,created_at)
            VALUES ('v','local_upload','personal-photo','p','vault/old.png',4,3,'image/png','png','spatial',
                    '展厅空间','pending','design','2026-01-01')""")
    db.initialize()
    db.initialize()
    with db.read() as conn:
        migrated = conn.execute("SELECT source_asset_id,local_asset_id,status FROM vault_items WHERE id='v'").fetchone()
        assert tuple(migrated) == (None, "personal-photo", "pending")
