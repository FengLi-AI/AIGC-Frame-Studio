from urllib.parse import quote
from concurrent.futures import ThreadPoolExecutor

import pytest
from fastapi import Depends, FastAPI, Request
from fastapi.testclient import TestClient

from app.actor import get_actor, resolve_actor
from app.main import create_app


API = "/api/v1"


def test_actor_context_decodes_both_header_encodings_and_is_scoped_to_request():
    probe = FastAPI(dependencies=[Depends(resolve_actor)])

    @probe.get("/")
    def who(request: Request):
        return get_actor(request)

    with TestClient(probe) as client:
        for name in (quote("林晨").encode(), "林晨".encode("utf-8")):
            headers = [(b"x-actor-name", name), (b"x-actor-role", b"designer")]
            assert client.get("/", headers=headers).json() == {"name": "林晨", "role": "member"}
        assert client.get("/").json() == {"name": "张伟", "role": "admin"}


@pytest.mark.parametrize("role", ["member", "designer", "director"])
def test_configuration_permissions_cover_existing_and_new_routes(client, role):
    headers = {"X-Actor-Role": role}
    for method, url, payload in (
        ("PUT", "/settings", {"mock_mode": False}),
        ("PUT", "/models/gpt_image", {"name": "新名称"}),
        ("DELETE", "/models/gpt_image", None),
        ("POST", "/settings/test-runninghub", None),
        ("POST", "/models/gpt_image/test", None),
        ("PUT", "/llm/config", {"model_name": "其他模型"}),
        ("POST", "/llm/test", None),
        ("PUT", "/prompt-optimizer/config", {"system_prompt": "修改提示词"}),
        ("POST", "/prompts/optimize", {"prompt": "木质展厅", "override_system_prompt": "仅预览"}),
    ):
        response = client.request(method, API + url, headers=headers, json=payload)
        assert response.status_code == 403, (url, response.text)
        assert response.json()["error"]["code"] == "FORBIDDEN_ROLE"
    response = client.put(API + "/templates/concept_generate/binding", headers=headers,
                          json={"execution_mode": "mock", "field_mappings": {}})
    assert response.status_code == (200 if role == "director" else 403)
    assert client.get(API + "/settings").json()["data"]["mock_mode"] is True
    for route in ("/settings", "/llm/config", "/models", "/prompt-optimizer/config"):
        assert client.get(API + route, headers=headers).is_success
    assert client.post(API + "/prompts/optimize", headers=headers, json={"prompt": "木质展厅"}).is_success


def test_unknown_and_ambiguous_roles_never_receive_admin_access(client):
    for headers in ({"X-Actor-Role": ""}, {"X-Actor-Role": "unknown"},
                    [("x-actor-role", "admin"), ("x-actor-role", "member")]):
        response = client.put(API + "/settings", headers=headers, json={"mock_mode": False})
        assert response.status_code == 403 and response.json()["error"]["code"] == "FORBIDDEN_ROLE"
    assert client.get(API + "/settings").json()["data"]["mock_mode"] is True


def test_hybrid_setting_upgrades_old_json_and_persists_and_clears(tmp_path):
    root = tmp_path / "storage"
    root.mkdir()
    (root / "config.json").write_text('{"mock_mode": false}', encoding="utf-8")
    with TestClient(create_app(root)) as client:
        original = client.get(API + "/settings").json()["data"]
        assert not original["mock_mode"] and original["vault_server_url"] == ""
        saved = client.put(API + "/settings", json={"vault_server_url": "http://192.168.1.50:8000/"})
        assert saved.json()["data"]["vault_server_url"] == "http://192.168.1.50:8000"
        assert saved.json()["data"]["mock_mode"] is False
        for invalid in ("not-a-url", "file:///tmp", "http://name:secret@host", "http://host:99999"):
            assert client.put(API + "/settings", json={"vault_server_url": invalid}).status_code == 422
    with TestClient(create_app(root)) as client:
        assert client.get(API + "/settings").json()["data"]["vault_server_url"] == "http://192.168.1.50:8000"
        cleared = client.put(API + "/settings", json={"vault_server_url": ""})
        assert cleared.json()["data"]["vault_server_url"] == ""


def test_internal_free_create_row_and_reserved_cli_names_do_not_change_v1_catalog(client):
    templates = client.get(API + "/templates").json()["data"]
    assert len(templates) == 4 and all(t["id"] != "free_create" for t in templates)
    assert client.put(API + "/templates/free_create/binding",
                      json={"execution_mode": "mock", "field_mappings": {}}).status_code == 404
    assert client.put(API + "/models/cli_codex", json={
        "name": "同名渠道", "provider_type": "openai_images",
    }).status_code == 409
    url = API + "/templates/concept_generate/binding"
    valid = client.put(url, json={"execution_mode": "local_cli", "model_id": "cli_codex"})
    assert valid.json()["data"]["model_id"] == "cli_codex"
    assert client.put(url, json={"execution_mode": "local_cli", "model_id": "made-up"}).status_code == 422


def test_first_model_list_discovers_local_models_and_preserves_old_commercial_ids(client, app, monkeypatch):
    probes = []

    async def detected(key, custom_path):
        probes.append(key)
        return {"detected": True, "resolved_path": "/mock/" + key, "logged_in": True, "status_message": "可用"}

    monkeypatch.setattr("app.routers.cli_providers.probe", detected)
    # Old versions allowed arbitrary commercial IDs, including future built-in CLI names.
    with app.state.db.write() as conn:
        conn.execute("""INSERT INTO model_endpoints(id,name,provider_type)
                        VALUES ('cli_codex','原有商业渠道','openai_images')""")
    assert client.put(API + "/settings", json={"mock_mode": False}).is_success
    with ThreadPoolExecutor(max_workers=2) as pool:
        models, status = [f.result().json()["data"] for f in
                          [pool.submit(client.get, API + path) for path in ("/models", "/cli-providers")]]
    assert {p["id"] for p in status} == set(probes)
    assert len(probes) == 4
    assert [m["provider_type"] for m in models if m["id"] == "cli_codex"] == ["openai_images"]
    assert [m["id"] for m in models if m["provider_type"] == "local_cli"] == ["cli_antigravity"]
    assert client.get(API + "/health").json()["data"]["mode"] == "live"
    assert client.get(API + "/models").json()["data"] == models and len(probes) == 4
