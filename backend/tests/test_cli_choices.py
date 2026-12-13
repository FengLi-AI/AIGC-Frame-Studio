from concurrent.futures import ThreadPoolExecutor
import json

from app.routers import cli_providers
from app.services import cli_runner
from app.services.cli_choices import candidate_path
from test_cli_providers import fake_cli, png
from test_tasks import API, await_task


def _two(client, project_id, tmp_path, monkeypatch):
    executable = fake_cli(tmp_path, "codex", generate="""
pathlib.Path("generated-1.png").write_bytes(base64.b64decode(encoded))
pathlib.Path("generated-2.png").write_bytes(base64.b64decode(encoded))
""")
    fallback = cli_providers.probe

    async def fake_only(key, custom=""):
        if key == "codex" and custom == str(executable):
            return await cli_runner.probe(key, custom)
        return await fallback(key, custom)

    monkeypatch.setattr(cli_providers, "probe", fake_only)
    response = client.post(f"{API}/cli-providers/codex/detect", json={"custom_binary_path": str(executable)})
    assert response.is_success
    client.put(f"{API}/settings", json={"mock_mode": False})
    payload = {"template_id": "free_create", "client_request_id": "duplicate-choice", "project_id": project_id,
               "model_id": "cli_codex", "inputs": {"prompt": "一座新展厅", "aspect_ratio": "3:4", "batch_size": 1}}
    result = client.post(f"{API}/tasks", json=payload)
    assert result.is_success, result.text
    task = await_task(client, result.json()["data"]["id"])
    assert task["status"] == "failed" and task["candidate_count"] == 2, task
    assert task["error_code"] == "CLI_SELECTION_REQUIRED" and not task["output_assets"]
    prompt = json.loads((tmp_path / "captured").read_text())[1]
    assert "严格生成 1 张" in prompt and "一座新展厅" in prompt
    assert str(tmp_path) not in json.dumps(task)
    executable.unlink()  # selecting a result must never call the CLI again
    return task["id"], payload


def test_choose_one_is_atomic_scoped_and_never_rebilled(app, client, project_id, tmp_path, monkeypatch):
    task_id, payload = _two(client, project_id, tmp_path, monkeypatch)
    path = f"{API}/tasks/{task_id}"
    url = f"{path}/candidates/0"
    params = {"project_id": project_id}
    result = client.get(url, params=params)
    assert result.content == png() and "no-store" in result.headers["cache-control"]
    assert client.get(url, params={"project_id": "wrong"}).status_code == 404
    assert client.get(f"{path}/candidates/3", params=params).status_code == 404
    assert client.post(path + "/choose", json={**params, "index": -1}).status_code == 422
    assert client.post(path + "/choose", json={"project_id": "wrong", "index": 1}).status_code == 404
    with ThreadPoolExecutor(max_workers=2) as pool:
        results = list(pool.map(lambda i: client.post(path + "/choose", json={**params, "index": i}), (0, 1)))
    assert sorted(response.status_code for response in results) == [200, 409]
    assert client.get(url, params=params).status_code == 409
    saved = client.post(f"{API}/tasks", json=payload).json()["data"]
    assert saved["id"] == task_id and saved["status"] == "succeeded" and not saved["error_code"]
    assert len(saved["output_assets"]) == 1 and saved["candidate_count"] == 0
    assert client.get(saved["output_assets"][0]["url"]).content == png()
    assert not list((app.state.storage / "outputs").glob("*.choice-*"))


def test_changed_choice_is_not_imported_or_left_after_project_removal(client, app, project_id, tmp_path, monkeypatch):
    task_id, _ = _two(client, project_id, tmp_path, monkeypatch)
    candidate_path(app.state.storage, task_id, 1).write_bytes(b"wrong")
    path = f"{API}/tasks/{task_id}"
    assert client.get(path + "/candidates/1", params={"project_id": project_id}).status_code == 409
    assert client.post(path + "/choose", json={"project_id": project_id, "index": 1}).status_code == 409
    assert client.get(path).json()["data"]["output_assets"] == []
    assert client.delete(f"{API}/projects/{project_id}").is_success
    assert not list((app.state.storage / "outputs").glob("*.choice-*"))


def test_quota_notice_never_invents_delay_or_discloses_raw_output():
    msg = cli_runner.quota_notice(b"", b"HTTP 429 Image generation quota exceeded. Resets in 4h40m59s. token=redacted")
    assert msg.code == "CLI_RATE_LIMITED" and "4 小时 40 分 59 秒" in str(msg)
    assert "redacted" not in str(msg)
    notice = cli_runner.quota_notice(
        b"", b"transport error (ResourceExhausted, HTTP 429): You have exhausted your capacity on this model. "
        b"Your quota will reset after 4h40m59s.: RESOURCE_EXHAUSTED")
    assert "4 小时 40 分 59 秒" in str(notice)
    assert cli_runner.quota_notice(b"ResourceExhausted", b"").code == "CLI_RATE_LIMITED"
    assert "后可重试" not in str(cli_runner.quota_notice(b"RESOURCE_EXHAUSTED", b""))
    assert cli_runner.quota_notice(b"generated-429.png", b"") is None


def test_cli_error_messages_distinguish_transport_login_and_tool_support():
    cases = [
        (b"stream disconnected before completion", "CLI_CONNECTION_FAILED"),
        (b"transport timed out", "CLI_CONNECTION_FAILED"),
        (b"workspace routing discovery failed", "CLI_CONNECTION_FAILED"),
        (b"HTTP 401 authentication required", "CLI_NOT_LOGGED_IN"),
        (b"image_generation is not supported", "CLI_TOOL_UNAVAILABLE"),
        (b"status unknown", "CLI_EXECUTION_FAILED"),
    ]
    for message, code in cases:
        failure = cli_runner.cli_failure(message, b"subscriber-name /secret/file token=redacted")
        assert failure.code == code
        assert not any(word in str(failure) for word in ("subscriber-name", "secret", "redacted"))
