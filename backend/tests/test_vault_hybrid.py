import httpx
import json
import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.services import task_manager
from test_free_create import image_bytes
from test_tasks import FakeProvider
from test_vault_intake import API, MEMBER, generate, submit, upload_asset
from test_vault_review import DIRECTOR, data, review


@pytest.fixture
def team_vault(tmp_path):
    station = create_app(tmp_path / "workstation")
    center = create_app(tmp_path / "team")
    station.state.vault_http_transport = httpx.ASGITransport(app=center)
    center.state.vault_http_transport = httpx.ASGITransport(app=station)
    with TestClient(station, base_url="http://workstation") as local, TestClient(center, base_url="http://vault-center") as team:
        data(local.put(API + "/settings", json={"vault_server_url": "http://vault-center"}))
        assert data(team.get(API + "/settings"))["vault_server_url"] == ""
        yield local, team


def test_team_vault_transfers_workflow_recipe_and_reference_files(team_vault, monkeypatch):
    local, team = team_vault
    provider = FakeProvider()
    monkeypatch.setattr(task_manager, "RunningHubClient", lambda *_: provider)
    data(local.put(API + "/settings", json={"mock_mode": False, "api_key": "offline-test-key"}))
    source = data(local.post(API + "/projects", json={"name": "我的原始画布"}))["id"]
    destination = data(local.post(API + "/projects", json={"name": "仅在工作站存在"}))["id"]
    assert not {source, destination}.intersection(p["id"] for p in data(team.get(API + "/projects")))

    images = {"白模或线稿图": image_bytes("white"), "风格参考图": image_bytes("brown")}
    base, style = [upload_asset(local, source, image) for image in images.values()]
    output = generate(local, source, "remote-vault-image", "white_model_render", engine="commercial",
                      base_image_asset_id=base["id"], style_image_asset_id=style["id"])
    cover = local.get(output["url"]).content
    item = data(submit(local, output["id"], submission_type="template", preset_name="原木展台"))
    assert item["source_type"] == "generated" and item["source_asset_id"] == output["id"]
    assert item["template_id"] == "white_model_render" and item["prompt"].startswith("利用原木")
    assert item["params"]["engine"] == "commercial" and item["params"]["seed"] > 0
    assert item["applicant_name"] == "顾宁" and item["status"] == "pending"
    assert set(images) == {ref["role"] for ref in item["reference_assets"]}
    assert data(submit(local, output["id"], submission_type="template", preset_name="原木展台"))["id"] == item["id"]

    ref = data(local.post(API + "/vault/uploads", headers=MEMBER,
                          files={"file": ("reference.png", images["风格参考图"], "image/png")}))
    assert ref["source_type"] == "local_upload" and ref["applicant_name"] == "顾宁"
    queue = API + "/vault/submissions"
    denied = local.get(queue, headers=MEMBER)
    assert denied.status_code == 403 and denied.json()["error"]["code"] == "FORBIDDEN_ROLE"
    pending = data(team.get(queue, headers=DIRECTOR))
    assert pending["pending_count"] == 2 and {r["id"] for r in pending["items"]} == {item["id"], ref["id"]}
    filtered = data(local.get(queue, headers=DIRECTOR, params={"status": "pending", "submission_type": "template"}))
    assert [r["id"] for r in filtered["items"]] == [item["id"]]
    assert data(local.get(API + "/vault/items", headers=MEMBER)) == []
    statuses = API + "/vault/statuses"
    assert data(local.get(statuses, params={"project_id": source}))[output["id"]]["status"] == "pending"

    preset_id = data(review(team, item["id"]))["linked_preset_id"]
    assert preset_id
    data(review(local, ref["id"]))
    assert data(local.get(statuses, params={"project_id": source}))[output["id"]]["status"] == "approved"
    published, = data(local.get(API + "/vault/items", params={"source_type": "template_sync", "q": "原木展台"}))
    assert published["id"] == item["id"] and published["reviewer_name"] == "林晨"
    data(local.delete(f"{API}/projects/{source}"))
    assert local.get(output["url"]).status_code == 404
    retried = data(submit(local, output["id"], submission_type="template", preset_name="再次点击"))
    assert retried["id"] == item["id"] and retried["linked_preset_id"] == preset_id
    assert team.get(item["url"], headers=MEMBER).content == cover
    forwarded = local.get(item["url"], headers=MEMBER)
    assert forwarded.headers["content-type"] == "image/png" and forwarded.content == cover
    for reference in item["reference_assets"]:
        assert local.get(reference["url"], headers=MEMBER).content == images[reference["role"]]

    action = f"{API}/vault/items/{item['id']}/import-to-project"
    remix = data(local.post(action, headers=MEMBER, json={"project_id": destination, "action": "remix"}))
    assert remix["asset"]["project_id"] == destination and local.get(remix["asset"]["url"]).content == cover
    refs = remix["reference_assets"]
    assert set(images) == {r["role"] for r in refs}
    for copied in refs:
        asset = copied["asset"]
        assert asset["project_id"] == destination and local.get(asset["url"]).content == images[copied["role"]]
    assert team.get(remix["asset"]["url"]).status_code == 404

    presets = API + "/style-presets"
    listed, = data(local.get(presets, headers=MEMBER))
    assert listed["id"] == preset_id and listed["usage_count"] == 0
    used = data(local.post(f"{presets}/{preset_id}/use", headers=MEMBER, json={"project_id": destination}))
    assert used["preset"]["usage_count"] == 1
    design_ref, = used["reference_assets"]
    assert design_ref["role"] == "风格参考图" and design_ref["asset"]["project_id"] == destination
    assert local.get(design_ref["asset"]["url"]).content == images["风格参考图"]
    assert design_ref["asset"]["id"] not in {r["asset"]["id"] for r in refs}

    data(local.post(f"{API}/vault/items/{item['id']}/track", headers=MEMBER, json={"action": "download"}))
    tracked, = data(team.get(API + "/vault/items", params={"source_type": "template_sync"}))
    assert tracked["remix_count"] == tracked["download_count"] == 1
    assert data(team.get(presets))[0]["usage_count"] == 1
    with local.app.state.db.read() as conn:
        assert conn.execute("SELECT count(*) FROM vault_items").fetchone()[0] == 0
    with team.app.state.db.read() as conn:
        assert conn.execute("SELECT count(*) FROM assets").fetchone()[0] == 0


@pytest.mark.parametrize("self_reference", [True, False], ids=["workstation_self", "two_proxies"])
def test_team_vault_detects_recursive_configuration(team_vault, self_reference):
    local, team = team_vault
    changed = local if self_reference else team
    data(changed.put(API + "/settings", json={"vault_server_url": "http://workstation"}))
    response = local.get(API + "/vault/items", headers=MEMBER)
    assert response.status_code == 508 and response.json()["error"]["code"] == "VAULT_PROXY_LOOP"
    assert data(local.get(API + "/health"))["mode"] == "mock"


def test_team_vault_offline_does_not_interrupt_personal_projects(team_vault):
    local, _ = team_vault

    def offline(request):
        raise httpx.ConnectError("simulated disconnect", request=request)

    local.app.state.vault_http_transport = httpx.MockTransport(offline)
    response = local.get(API + "/vault/items", headers=MEMBER)
    assert response.status_code == 502 and response.json()["error"]["code"] == "VAULT_SERVER_UNAVAILABLE"
    assert data(local.get(API + "/health"))["mode"] == "mock"
    created = data(local.post(API + "/projects", json={"name": "离线设计项目"}))
    assert created["id"] in {p["id"] for p in data(local.get(API + "/projects"))}


def test_lost_counter_receipt_replays_without_duplicate_import_or_increment(team_vault):
    local, team = team_vault
    raw = image_bytes("turquoise")
    shared = data(team.post(API + "/vault/uploads", headers=MEMBER, files={"file": ("swatch.png", raw, "image/png")}))
    data(review(team, shared["id"]))
    origin = httpx.ASGITransport(app=team.app)
    receipts = []

    async def lose_first_receipt(request):
        response = await origin.handle_async_request(request)
        if request.url.path.endswith("/events"):
            receipts.append(await request.aread())
            if len(receipts) == 1:
                await response.aclose()
                raise httpx.ReadError("acknowledgement lost after commit", request=request)
        return response

    local.app.state.vault_http_transport = httpx.MockTransport(lose_first_receipt)
    destination = data(local.post(API + "/projects", json={"name": "断线恢复"}))["id"]
    url = f"{API}/vault/items/{shared['id']}/import-to-project"
    downloaded = data(local.post(url, headers=MEMBER, json={"action": "use_as_reference", "project_id": destination}))
    assert local.get(downloaded["asset"]["url"]).content == raw and len(receipts) == 1
    assert data(team.get(API + "/vault/items"))[0]["import_count"] == 1
    assert data(local.get(API + "/vault/items"))[0]["import_count"] == 1
    assert len(receipts) == 2 and receipts[0] == receipts[1]
    with local.app.state.db.read() as conn:
        assert conn.execute("SELECT count(*) FROM assets WHERE project_id=?", (destination,)).fetchone()[0] == 1


def test_creation_statuses_are_isolated_by_workstation_even_with_shared_stream_id(team_vault, tmp_path):
    first, team = team_vault
    other_app = create_app(tmp_path / "other-workstation")
    other_app.state.vault_http_transport = httpx.ASGITransport(app=team.app)
    with TestClient(other_app, base_url="http://other-workstation") as second:
        data(second.put(API + "/settings", json={"vault_server_url": "http://vault-center"}))
        clients = [first, second, team]
        assets = [upload_asset(client, "creation_stream")["id"] for client in clients]
        for client, key in zip(clients, assets):
            data(submit(client, key))
        for client, key in zip(clients, assets):
            statuses = data(client.get(API + "/vault/statuses", params={"project_id": "creation_stream"}))
            assert list(statuses) == [key] and statuses[key]["status"] == "pending"
        assert data(team.get(API + "/vault/submissions", headers=DIRECTOR))["pending_count"] == 3


def test_remote_errors_and_unexpected_content_use_standard_error_envelopes(team_vault):
    local, _ = team_vault
    bad = [httpx.Response(200, json={"ok": True, "data": "unexpected"}),
           httpx.Response(404, html="<h1>unrelated site</h1>"), httpx.Response(200, text="oops")]
    for response in bad:
        local.app.state.vault_http_transport = httpx.MockTransport(lambda _: response)
        error = local.get(API + "/vault/items")
        assert error.status_code == 502 and error.json()["error"]["code"] == "VAULT_SERVER_UNAVAILABLE"
    html = httpx.MockTransport(lambda _: httpx.Response(200, html="<h1>not an image</h1>"))
    local.app.state.vault_http_transport = html
    assert local.get(API + "/vault/items/example/file").status_code == 502
    invalid = local.post(API + "/vault/submissions", content=b"[", headers={"Content-Type": "application/json"})
    assert invalid.status_code == 422 and invalid.json()["error"]["code"] == "INVALID_REQUEST"


def test_shared_intake_rejects_direct_model_provenance_and_project_paths(team_vault):
    _, team = team_vault
    url = API + "/vault/_transfer/submissions"
    assert team.post(url).status_code == 404
    recipe = {"source_asset_id": "sample", "source_type": "generated", "source_project_id": "creation_stream",
              "template_id": "concept_generate", "model_id": None, "engine_label": "试用",
              "source_execution_mode": "model_api", "workflow_eligible": True, "prompt": "展台",
              "params": {"aspect_ratio": "1:1", "api_key": "should-never-be-persisted"}, "refs": []}
    def send(recipe, submission_type):
        application = {"asset_id": "sample", "submission_type": submission_type, "preset_name": "参考"}
        return team.post(url, headers={"x-aigc-vault-hop": "1"}, files={"files": ("could_be_any_name", image_bytes("red"))},
                         data={"recipe": json.dumps(recipe), "submission": json.dumps(application)})
    ineligible = send(recipe, "template")
    assert ineligible.status_code == 422 and ineligible.json()["error"]["code"] == "TEMPLATE_WORKFLOW_REQUIRED"
    assert send({**recipe, "file_path": "../../outside"}, "asset").status_code == 422
    submitted = data(send(recipe, "asset"))
    assert submitted["template_id"] is None and submitted["params"] == {"aspect_ratio": "1:1"}
