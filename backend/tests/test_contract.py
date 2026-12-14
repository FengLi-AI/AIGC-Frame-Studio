import pytest
from fastapi.testclient import TestClient

from app.main import create_app
from app.routers import settings


API = "/api/v1"
EXPECTED = {
    "/health": ["get"], "/settings": ["get", "put"], "/settings/test-runninghub": ["post"],
    "/projects": ["get", "post"], "/projects/{project_id}": ["patch", "delete"],
    "/templates": ["get", "post"], "/templates/{template_id}": ["put", "delete"],
    "/templates/{template_id}/definition": ["get"], "/templates/{template_id}/restore": ["post"], "/templates/{template_id}/binding": ["put"], "/assets/upload": ["post"],
    "/assets/{asset_id}/file": ["get"], "/assets/{asset_id}": ["patch"],
    "/projects/{project_id}/assets": ["get"], "/tasks": ["post"], "/tasks/{task_id}": ["get"],
    "/projects/{project_id}/tasks": ["get"], "/projects/{project_id}/canvas": ["get", "put"],
    "/models": ["get"], "/models/{model_id}": ["put", "delete"], "/models/{model_id}/test": ["post"],
    "/cli-providers": ["get"], "/cli-providers/{provider_id}": ["put"], "/cli-providers/{provider_id}/detect": ["post"],
    "/llm/config": ["get", "put"], "/llm/test": ["post"], "/prompt-optimizer/config": ["get", "put"],
    "/prompts/optimize": ["post"], "/prompts/recommend-template": ["post"], "/creation/tasks": ["get"],
    "/tasks/{task_id}/candidates/{index}": ["get"], "/tasks/{task_id}/choose": ["post"],
    "/vault/my-submissions": ["get"], "/vault/submissions": ["post", "get"], "/vault/uploads": ["post"], "/vault/statuses": ["get"],
    "/vault/items": ["get"], "/vault/items/{vault_id}": ["delete", "get"],
    "/vault/submissions/{vault_id}/review": ["post"], "/vault/submissions/{vault_id}/reclassify": ["post"],
    "/vault/items/{vault_id}/file": ["get"], "/vault/items/{vault_id}/refs/{ref_index}": ["get"],
    "/vault/items/{vault_id}/svg": ["get"], "/vault/items/{vault_id}/import-to-project": ["post"],
    "/vault/items/{vault_id}/track": ["post"], "/style-presets": ["get"],
    "/style-presets/{preset_id}/use": ["post"], "/style-presets/{preset_id}": ["delete"],
    "/agent/config": ["get", "put"], "/agent/test": ["post"],
    "/projects/{project_id}/agent/messages": ["get"], "/projects/{project_id}/agent/reset": ["post"],
    "/projects/{project_id}/agent/attachments": ["post"],
    "/projects/{project_id}/agent/attachments/{attachment_id}/preview": ["get"],
    "/projects/{project_id}/agent/chat": ["post"],
    "/projects/{project_id}/agent/plans/{plan_id}/execute": ["post"],
}


def test_contract_routes_default_config_and_cors(client):
    published = client.get("/openapi.json").json()["paths"]
    assert {path: set(methods) for path, methods in published.items() if path.startswith(API)} == {
        API + path: set(methods) for path, methods in EXPECTED.items()
    }
    assert client.get(API + "/health").json()["data"]["mode"] == "mock"
    for origin in ("http://127.0.0.1:5173", "http://localhost:5173"):
        preflight = client.options(API + "/tasks", headers={
            "Origin": origin, "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type",
        })
        assert preflight.status_code == 200
        assert preflight.headers["access-control-allow-origin"] == origin
    missing = client.get(API + "/missing")
    assert missing.status_code == 404
    assert missing.json()["ok"] is False


def test_binding_and_masked_config_survive_restart(tmp_path):
    storage = tmp_path / "storage"
    mapping = {"prompt": {"nodeId": "6", "fieldName": "text"},
               "base_image": {"nodeId": "12", "fieldName": "image"}}
    key = "example-key-for-tests-abcd"
    with TestClient(create_app(storage)) as session:
        templates = session.get(API + "/templates").json()["data"]
        assert [template["id"] for template in templates] == [
            "white_model_render", "concept_generate", "graphic_asset_icon", "image_refine_inpaint",
        ]
        assert all(t["ui_schema"]["fields"] and t["is_bound"] and t["builtin_routing"] for t in templates)
        assert {key for t in templates for key in t["workflow_ids"]} == {
            "WF1", "WF1B", "WF2", "WF3A", "WF3B", "WF4A", "WF4B",
        }
        binding = {"execution_mode": "runninghub_workflow", "runninghub_id": "10003", "field_mappings": mapping}
        response = session.put(API + "/templates/white_model_render/binding", json=binding)
        assert response.status_code == 200
        assert response.json()["data"]["is_bound"] is True
        saved = session.put(API + "/settings", json={
            "base_url": "https://runninghub.ai/", "mock_mode": False, "api_key": key,
        }).json()["data"]
        assert saved["api_key"].endswith("abcd") and key != saved["api_key"]
        assert session.put(API + "/settings", json=saved).status_code == 200
        assert key not in session.get(API + "/settings").text
    with TestClient(create_app(storage)) as session:
        assert session.get(API + "/health").json()["data"]["mode"] == "live"
        assert session.app.state.settings.get()["api_key"] == key
        same = session.get(API + "/templates").json()["data"][0]
        assert same["field_mappings"] == mapping
        assert same["runninghub_id"] == "10003"
        assert (storage / "config.json").stat().st_mode & 0o077 == 0


def test_account_check_uses_saved_settings(client, monkeypatch):
    no_key = client.post(API + "/settings/test-runninghub")
    assert no_key.status_code == 400
    assert no_key.json()["error"]["code"] == "API_KEY_MISSING"
    captured = []

    class AccountClient:
        def __init__(self, base_url, api_key):
            captured.append((base_url, api_key))

        async def __aenter__(self):
            return self

        async def __aexit__(self, *args):
            pass

        async def account(self):
            return {"remainCoins": "12"}

    monkeypatch.setattr(settings, "RunningHubClient", AccountClient)
    client.put(API + "/settings", json={"api_key": "test-key"})
    check = client.post(API + "/settings/test-runninghub")
    assert check.json()["data"] == {"connected": True, "account": {"remainCoins": "12"}}
    assert captured == [("https://www.runninghub.cn", "test-key")]


def test_bad_configuration_has_safe_error_envelope(client):
    body = {"api_key": "never-return-this-key", "base_url": "https://example.org"}
    bad = client.put(API + "/settings", json=body)
    assert bad.status_code == 422
    assert bad.json()["ok"] is False and body["api_key"] not in bad.text
    assert client.get(API + "/settings").json()["data"]["api_key"] == ""
    settings = {"execution_mode": "runninghub_webapp", "runninghub_id": "123",
                "field_mappings": {"prompt": {"nodeId": "", "fieldName": "text"}}}
    assert client.put(API + "/templates/concept_generate/binding", json=settings).status_code == 422


def test_model_binding_accepts_legacy_and_new_names_and_rolls_back_invalid_target(client):
    route = API + "/templates/concept_generate/binding"
    for target_key in ("runninghub_id", "model_id"):
        saved = client.put(route, json={"execution_mode": "model_api", target_key: "gpt_image"})
        assert saved.status_code == 200, saved.text
        template = saved.json()["data"]
        assert template["runninghub_id"] == template["model_id"] == "gpt_image"
        assert template["is_bound"]
    for invalid in ({"model_id": "missing"}, {"model_id": "seedream", "runninghub_id": "gpt_image"}):
        assert client.put(route, json={"execution_mode": "model_api", **invalid}).status_code == 422
    stored = next(t for t in client.get(API + "/templates").json()["data"] if t["id"] == "concept_generate")
    assert stored == template
    reset = client.put(route, json={"execution_mode": "mock", "field_mappings": {}}).json()["data"]
    assert reset["model_id"] is None and not reset["is_bound"]


def test_second_server_cannot_migrate_an_active_storage(tmp_path, monkeypatch):
    store = tmp_path / "storage"
    with TestClient(create_app(store)):
        competing = create_app(store)

        def unexpected_migration():
            pytest.fail("second process attempted to migrate a live database")

        monkeypatch.setattr(competing.state.db, "initialize", unexpected_migration)
        with pytest.raises(RuntimeError, match="另一个后端进程"):
            with TestClient(competing):
                pass
