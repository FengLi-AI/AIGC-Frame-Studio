import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from urllib.parse import quote

import pytest

from app.common import new_id, now
from app.services import vault_classifier


API = "/api/v1"
DIRECTOR = {"X-Actor-Role": "director", "X-Actor-Name": quote("林晨")}
MEMBER = {"X-Actor-Role": "member"}
TAGS = ["原木极简", "室内设计", "暖色灯光"]


def add_row(app, *, template=False, asset="output", project="creation_stream", prompt="原木展台", **overrides):
    key = new_id("vault")
    refs = [{"field": field, "file_path": f"vault/refs/{field}.png", "role": role, "width": 16, "height": 16}
            for field, role in (("base_image", "白模或线稿图"), ("style_image", "风格参考图"))]
    row = {"id": key, "source_type": "generated", "submission_type": "template" if template else "asset",
           "preset_name": "原木展厅" if template else None, "source_asset_id": asset, "source_project_id": project,
           "file_path": "vault/" + key + ".png", "width": 16, "height": 16, "mime_type": "image/png",
           "asset_format": "png", "prompt": prompt, "reference_assets_json": json.dumps(refs),
           "engine_label": "白模转效果图", "template_id": "white_model_render", "model_id": None,
           "params_json": '{"engine":"commercial"}', "direction": "spatial", "sub_category": "展厅空间",
           "tags_json": json.dumps(TAGS, ensure_ascii=False), "ai_classified": 0, "status": "pending",
           "applicant_name": "设计组", "created_at": now(), **overrides}
    with app.state.db.write() as conn:
        if project == "creation_stream":
            conn.execute("""INSERT OR IGNORE INTO assets (id, project_id, kind, file_path, width, height, mime_type,
                         created_at) VALUES (?,?,'output',?,16,16,'image/png',?)""",
                         (asset, project, f"outputs/{asset}.png", now()))
        conn.execute(f"INSERT INTO vault_items ({', '.join(row)}) VALUES ({', '.join('?' for _ in row)})",
                     tuple(row.values()))
    (app.state.storage / row["file_path"]).touch()
    return key


def review(client, key, action="approve", **extra):
    return client.post(f"{API}/vault/submissions/{key}/review", headers=DIRECTOR, json={"action": action, **extra})


def data(resp):
    assert resp.status_code == 200, resp.text
    return resp.json()["data"]


def test_publication_creates_one_preset_with_reusable_refs_and_no_duplicate_gallery_entry(client, app):
    first = add_row(app, asset="image")
    assert data(review(client, first))["tags"] == TAGS
    with app.state.db.write() as conn:
        conn.execute("UPDATE vault_items SET download_count=5 WHERE id=?", (first,))
    promoted = add_row(app, template=True, asset="image")
    statuses = API + "/vault/statuses?project_id=creation_stream"
    assert data(client.get(statuses))["image"]["vault_id"] == promoted
    assert [v["id"] for v in data(client.get(API + "/vault/items"))] == [first]
    kwargs = {"direction": "graphic", "sub_category": "海报与主视觉", "tags": ["风格一", "风格二", "风格三"],
              "preset_name": "编辑后的名字"}
    with ThreadPoolExecutor(2) as pool:
        calls = list(pool.map(lambda _: review(client, promoted, **kwargs), range(2)))
    assert sorted(c.status_code for c in calls) == [200, 409]
    assert next(c for c in calls if c.status_code == 409).json()["error"]["code"] == "VAULT_ALREADY_REVIEWED"
    item, = data(client.get(API + "/vault/items"))
    assert item["id"] == promoted and item["source_type"] == "template_sync" and item["download_count"] == 5
    assert item["reviewer_name"] == "林晨" and item["applicant_name"] == "设计组" and item["reviewed_at"]
    assert item["preset_name"] == kwargs["preset_name"] and data(client.get(statuses))["image"]["status"] == "approved"
    assert [a["role"] for a in item["reference_assets"]] == ["白模或线稿图", "风格参考图"]
    preset, = data(client.get(API + "/style-presets", headers=MEMBER))
    for k in ("prompt", "params", "tags", "direction", "sub_category"):
        assert preset[k] == item[k]
    assert preset["name"] == kwargs["preset_name"] and preset["id"] == item["linked_preset_id"]
    assert preset["creator_name"] == "设计组" and preset["cover_url"] == item["url"]
    assert preset["reference_assets"][0]["url"] == item["reference_assets"][1]["url"]
    assert [ref["role"] for ref in preset["reference_assets"]] == ["风格参考图"]
    assert data(client.delete(f"{API}/style-presets/{preset['id']}", headers=DIRECTOR))["id"] == preset["id"]
    assert data(client.get(API + "/style-presets")) == []
    assert [v["id"] for v in data(client.get(API + "/vault/items"))] == [promoted]


def test_approval_rolls_back_both_tables_on_failed_final_item_update(client, app):
    key = add_row(app, template=True)
    with app.state.db.write() as conn:
        conn.execute("""CREATE TRIGGER injected_failure BEFORE UPDATE OF linked_preset_id ON vault_items
                        WHEN NEW.status='approved' BEGIN SELECT RAISE(ABORT, 'mock publication failure'); END""")
    with pytest.raises(sqlite3.IntegrityError, match="mock publication failure"):
        review(client, key)
    with app.state.db.write() as conn:
        assert conn.execute("SELECT COUNT(*) FROM style_presets").fetchone()[0] == 0
        row = conn.execute("SELECT status, linked_preset_id, reviewed_at FROM vault_items WHERE id=?", (key,)).fetchone()
        assert tuple(row) == ("pending", None, None)
        conn.execute("DROP TRIGGER injected_failure")
    preset_id = data(review(client, key))["linked_preset_id"]
    assert data(client.delete(f"{API}/vault/items/{key}", headers=DIRECTOR))["id"] == key
    assert data(client.get(API + "/style-presets")) == data(client.get(API + "/vault/items")) == []
    with app.state.db.read() as conn:
        assert conn.execute("SELECT status FROM style_presets WHERE id=?", (preset_id,)).fetchone()[0] == "archived"


def test_filters_pagination_queue_and_rejected_promotion(client, app):
    older = add_row(app, asset="a", prompt="企业路演 100%")
    data(review(client, older))
    newer = add_row(app, template=True, asset="b", prompt="受众人群")
    data(review(client, newer, preset_name="医疗海报", direction="graphic", sub_category="海报与主视觉",
                tags=["健康配色", "平面设计", "医疗风格"]))
    pending = add_row(app, template=True, asset="a", prompt="新图")
    other = add_row(app, project="other", asset="z")
    public = API + "/vault/items"
    assert [it["id"] for it in data(client.get(public))] == [newer, older]
    assert [it["id"] for it in data(client.get(public, params={"limit": 1, "offset": 1}))] == [older]
    for query in ("医疗", "健康配色", "海报与主视觉", "受众人群"):
        assert [it["id"] for it in data(client.get(public, params={"q": query}))] == [newer]
    assert [it["id"] for it in data(client.get(public, params={"q": "%"}))] == [older]
    assert len(data(client.get(public, params={"q": "设计组"}))) == len(data(client.get(public, params={"q": "白模"}))) == 2
    for params in ({"direction": "graphic"}, {"source_type": "template_sync"}, {"sub_category": "海报与主视觉"}):
        assert [it["id"] for it in data(client.get(public, params=params))] == [newer]
    with app.state.db.write() as conn:
        conn.execute("UPDATE vault_items SET remix_count=1, download_count=2 WHERE id=?", (older,))
    for order in ("most_remixed", "most_downloaded"):
        assert [it["id"] for it in data(client.get(public, params={"sort": order}))] == [older, newer]
    queue = API + "/vault/submissions"
    filtered = data(client.get(queue, headers=DIRECTOR, params={"submission_type": "template"}))
    assert filtered["pending_count"] == 2 and [i["id"] for i in filtered["items"]] == [pending]
    assert review(client, pending, direction="graphic", sub_category="白模参考").status_code == 422
    assert review(client, pending, tags=["重复", "重复", "别的"]).status_code == 422
    assert review(client, pending, tags=["modern", "科技展厅", "暖光"]).status_code == 422
    assert data(review(client, pending, "reject", reject_reason="参考不足"))["reject_reason"] == "参考不足"
    assert data(client.get(queue, headers=DIRECTOR, params={"status": "rejected"}))["items"][0]["id"] == pending
    assert data(client.get(API + "/vault/statuses?project_id=creation_stream"))["a"]["vault_id"] == older
    statuses = data(client.get(API + "/vault/statuses?project_id=other"))
    assert list(statuses) == ["z"] and statuses["z"]["vault_id"] == other


def test_moderator_permissions_and_missing_records(client):
    for method, suffix, payload in (
        ("GET", "/vault/submissions", None),
        ("POST", "/vault/submissions/unknown/review", {"action": "approve"}),
        ("POST", "/vault/submissions/unknown/reclassify", None),
        ("DELETE", "/vault/items/unknown", None),
        ("DELETE", "/style-presets/unknown", None),
    ):
        resp = client.request(method, API + suffix, headers=MEMBER, json=payload)
        assert resp.status_code == 403 and resp.json()["error"]["code"] == "FORBIDDEN_ROLE"
        if method != "GET":
            missing = client.request(method, API + suffix, headers=DIRECTOR, json=payload)
            assert missing.status_code == 404
            assert missing.json()["error"]["code"] == ("STYLE_PRESET_NOT_FOUND" if "style-presets" in suffix
                                                     else "VAULT_ITEM_NOT_FOUND")


def test_reclassification_keeps_newer_review_and_updates_published_preset(client, app, monkeypatch):
    key = add_row(app, template=True)
    started, resume = Event(), Event()
    result = {"direction": "graphic", "sub_category": "图标与素材", "tags": ["插画图标", "简洁构图", "扁平设计"],
              "ai_classified": True}

    async def classify(*args, **kwargs):
        import asyncio
        started.set()
        assert await asyncio.to_thread(resume.wait, 3)
        return result

    monkeypatch.setattr(vault_classifier, "classify", classify)
    url = f"{API}/vault/submissions/{key}/reclassify"
    with ThreadPoolExecutor(1) as pool:
        pending = pool.submit(client.post, url, headers=DIRECTOR)
        try:
            assert started.wait(2)
            item = data(review(client, key))
        finally:
            resume.set()
        response = pending.result()
    assert response.status_code == 409 and response.json()["error"]["code"] == "VAULT_ALREADY_REVIEWED"
    assert data(client.get(API + "/style-presets"))[0]["tags"] == item["tags"]
    reclassified = data(client.post(url, headers=DIRECTOR))
    for field, value in result.items():
        assert reclassified[field] == value
    assert data(client.get(API + "/style-presets"))[0]["tags"] == result["tags"]


def test_personal_inbox_does_not_include_other_applicants_or_expose_unapproved_recipe(client, app):
    actor = {**MEMBER, "X-Actor-Name": quote("吴岚")}
    key = add_row(app, asset="new", applicant_name="吴岚")
    other = add_row(app, asset="another", applicant_name="陈明")
    # Query parameters must not let the request substitute another identity.
    url = API + "/vault/my-submissions"
    inbox = data(client.get(url, headers=actor, params={"applicant_name": "陈明"}))
    assert [row["id"] for row in inbox] == [key]
    assert data(client.get(url, headers=DIRECTOR)) == []
    for item in (key, other):
        assert client.get(f"{API}/vault/items/{item}", headers=actor).status_code == 404
    data(review(client, key, "reject", reject_reason="需补充授权信息"))
    rejected, = data(client.get(url, headers=actor))
    assert rejected["status"] == "rejected" and rejected["reject_reason"] == "需补充授权信息"
    assert client.get(f"{API}/vault/items/{key}", headers=actor).status_code == 404
    data(review(client, other))
    assert data(client.get(f"{API}/vault/items/{other}", headers=actor))["status"] == "approved"
    assert [row["id"] for row in data(client.get(url, headers=actor))] == [key]
