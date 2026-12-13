import asyncio
import base64
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
import json
from threading import Barrier, Event

from fastapi.testclient import TestClient
import httpx
from PIL import Image
import pytest

from app.common import ApiError
from app.main import create_app
from app.services import mock_runner, task_manager
from app.services.commercial_client import CommercialClient
from test_model_router import configure
from test_tasks import API, FakeProvider, await_task, enable_live


def image_bytes(color):
    stream = BytesIO()
    Image.new("RGB", (15, 12), color).save(stream, format="PNG")
    return stream.getvalue()


def upload(client, project_id, color):
    data = image_bytes(color)
    response = client.post(f"{API}/assets/upload", data={"project_id": project_id, "kind": "upload"},
                           files={"file": ("example.png", data, "image/png")})
    assert response.is_success, response.text
    return response.json()["data"]["id"], data


def request(project_id, request_id="free", **inputs):
    return {"client_request_id": request_id, "project_id": project_id, "template_id": "free_create",
            "inputs": {"prompt": "组合为一个主题展陈空间", "aspect_ratio": "3:4", "batch_size": 1, **inputs}}


def live(client):
    result = client.put(f"{API}/settings", json={"api_key": "", "mock_mode": False})
    assert result.is_success, result.text


def seed_cli(app):
    # No external executable or real subscription is used by these routing tests.
    with app.state.db.write() as conn:
        conn.execute("""UPDATE cli_providers SET enabled=1, logged_in=1, detected=1,
                        resolved_path='/fixture/codex', checked=1 WHERE id='codex'""")


@pytest.mark.parametrize("protocol", ["openai_images", "openai_chat_image", "gemini_native"])
def test_commercial_free_create_preserves_three_ordered_references(client, project_id, monkeypatch, protocol):
    live(client)
    configure(client, "relay", provider_type=protocol)
    refs = [upload(client, project_id, color) for color in ("red", "green", "blue")]
    ids = [entry[0] for entry in refs]
    contents = [entry[1] for entry in refs]
    encoded = [base64.b64encode(data).decode() for data in contents]
    creates = []

    def upstream(call):
        creates.append(call)
        if protocol == "openai_images":
            assert call.url.path.endswith("/images/edits")
            assert all(call.content.count(data) == 1 for data in contents)
            positions = [call.content.index(data) for data in contents]
            assert positions == sorted(positions)
            return httpx.Response(200, json={"data": [{"b64_json": encoded[0]}]})
        payload = json.loads(call.content)
        if protocol == "openai_chat_image":
            choices = payload["messages"][0]["content"]
            images = [part["image_url"]["url"].split(",", 1)[1] for part in choices if part["type"] == "image_url"]
            assert images == encoded
            data = {"choices": [{"message": {"images": [{"image_url": "data:image/png;base64," + encoded[0]}]}}]}
        else:
            parts = payload["contents"][0]["parts"]
            assert [part["inlineData"]["data"] for part in parts if "inlineData" in part] == encoded
            data = {"candidates": [{"content": {"parts": [{"inlineData": {"data": encoded[0], "mimeType": "image/png"}}]}}]}
        return httpx.Response(200, json=data)

    monkeypatch.setattr(task_manager, "CommercialClient",
                        lambda cfg: CommercialClient(cfg, transport=httpx.MockTransport(upstream)))
    # The creation form and existing API clients send a named slot plus the array.
    alias = "reference_image_asset_id" if protocol == "gemini_native" else "style_image_asset_id"
    payload = request(project_id, **{alias: ids[0]}, reference_image_asset_ids=ids)
    response = client.post(f"{API}/tasks", json=payload)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert (task["template_id"], task["model_id"], task["status"]) == ("free_create", "relay", "succeeded"), task
    assert task["inputs"] == payload["inputs"] and task["parent_asset_id"] == ids[0]
    assert client.get(task["output_assets"][0]["url"]).content == contents[0]
    assert client.get(f"{API}/projects/{project_id}/tasks").json()["data"] == [task]
    assert len(creates) == 1


def test_custom_runninghub_binding_receives_uploaded_reference_array(client, project_id, monkeypatch):
    class NamedUploads(FakeProvider):
        async def upload(self, path):
            self.uploaded.append(path.read_bytes())
            return f"{len(self.uploaded)}.png"

    provider = NamedUploads()
    monkeypatch.setattr(task_manager, "RunningHubClient", lambda *_: provider)
    enable_live(client, {"reference_image_asset_ids": {"nodeId": "8", "fieldName": "images"},
                         "prompt": {"nodeId": "1", "fieldName": "text"}})
    a, b = [upload(client, project_id, color) for color in ("purple", "yellow")]
    payload = {"client_request_id": "custom-array", "project_id": project_id,
               "template_id": "concept_generate",
               "inputs": {"prompt": "组合", "style_image_asset_id": a[0], "reference_image_asset_ids": [a[0], b[0]]}}
    response = client.post(f"{API}/tasks", json=payload)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded" and provider.uploaded == [a[1], b[1]]
    nodes = provider.submissions[0][2]
    assert {node["fieldName"]: node["fieldValue"] for node in nodes} == {"images": ["1.png", "2.png"], "text": "组合"}


def test_auto_prefers_local_cli_and_concurrent_posts_share_one_run(client, app, project_id, monkeypatch):
    configure(client, "other")
    seed_cli(app)
    live(client)
    base, raw_base = upload(client, project_id, "black")
    style, raw_style = upload(client, project_id, "yellow")
    calls = []

    async def generate(endpoint, inputs, references, targets):
        calls.append(endpoint["provider_id"])
        assert [p.read_bytes() for p in references] == [raw_base, raw_style]
        for target in targets:
            target.write_bytes(raw_style)

    monkeypatch.setattr(task_manager, "generate_cli", generate)
    payload = request(project_id, input_image_asset_id=base, reference_image_asset_ids=[style, base], batch_size=2)
    ready = Barrier(4)

    def submit(_):
        ready.wait(timeout=5)
        response = client.post(f"{API}/tasks", json=payload)
        assert response.is_success, response.text
        return response.json()["data"]["id"]

    with ThreadPoolExecutor(max_workers=4) as pool:
        ids = list(pool.map(submit, range(4)))
    task = await_task(client, ids[0])
    assert len(set(ids)) == 1 and calls == ["codex"]
    assert (task["status"], task["execution_mode"], task["model_id"]) == ("succeeded", "local_cli", "cli_codex")
    assert task["inputs"]["input_image_asset_id"] == base and task["parent_asset_id"] == base
    for asset in task["output_assets"]:
        assert asset["source_task_id"] == task["id"] and asset["parent_asset_id"] == base
        assert client.get(asset["url"]).content == raw_style
    assert len(task["output_assets"]) == 2


def test_auto_commercial_skips_seedream3_only_for_unsupported_requests(client, project_id, monkeypatch):
    live(client)
    configure(client, "seedream", base_url="https://ark.cn-beijing.volces.com/api/v3",
              model_name="doubao-seedream-3-0-t2i-250415", supports_reference_image=True)
    configure(client, "generic")
    ref, data = upload(client, project_id, "blue")
    submitted = []

    def upstream(call):
        submitted.append((call.url.host, call.url.path))
        count = json.loads(call.content).get("n", 1) if call.url.path.endswith("generations") else 1
        return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(data).decode()}] * count})

    monkeypatch.setattr(task_manager, "CommercialClient",
                        lambda cfg: CommercialClient(cfg, transport=httpx.MockTransport(upstream)))
    for sequence, (options, model) in enumerate([
        ({}, "seedream"), ({"batch_size": 2}, "generic"), ({"reference_image_asset_ids": [ref]}, "generic")
    ]):
        result = client.post(f"{API}/tasks", json=request(project_id, f"auto-{sequence}", **options))
        assert result.is_success, result.text
        task = await_task(client, result.json()["data"]["id"])
        assert (task["status"], task["model_id"], len(task["output_assets"])) == (
            "succeeded", model, options.get("batch_size", 1)
        )
    explicit = {**request(project_id, "explicit-seedream", batch_size=2), "model_id": "seedream"}
    result = client.post(f"{API}/tasks", json=explicit)
    task = await_task(client, result.json()["data"]["id"])
    assert task["model_id"] == "seedream" and task["status"] == "failed" and "单张" in task["error_message"]
    assert submitted == [("ark.cn-beijing.volces.com", "/api/v3/images/generations"),
                         ("image.example", "/v1/images/generations"), ("image.example", "/v1/images/edits")]


def test_mock_fallback_contact_sheet_and_reference_validation(client, app, project_id, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0.001)
    live(client)
    first, _ = upload(client, project_id, "red")
    second, _ = upload(client, project_id, "blue")
    response = client.post(f"{API}/tasks", json=request(project_id, reference_image_asset_ids=[first, second]))
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded" and task["execution_mode"] == "mock"
    with Image.open(BytesIO(client.get(task["output_assets"][0]["url"]).content)) as out:
        assert out.width * 4 == out.height * 3
        assert out.getpixel((10, 10)) == (255, 0, 0) and out.getpixel((out.width - 10, 10)) == (0, 0, 255)
    for value in ("bad", ["missing"], [1], [""], None):
        assert client.post(f"{API}/tasks", json=request(project_id, "bad-ref", reference_image_asset_ids=value)).status_code == 422
    other = client.post(f"{API}/projects", json={"name": "其他项目"}).json()["data"]["id"]
    assert client.post(f"{API}/tasks", json=request(other, "cross-project", reference_image_asset_ids=[first])).status_code == 422
    assert client.post(f"{API}/tasks", json=request(project_id, "disagree", input_image_asset_id=first,
                                                     base_image_asset_id=second)).status_code == 422


def test_explicit_cli_preflight_runtime_progress_and_errors(client, app, project_id, monkeypatch):
    live(client)
    payload = {**request(project_id), "model_id": "cli_codex", "template_id": "concept_generate"}
    missing = client.post(f"{API}/tasks", json=payload)
    assert missing.status_code == 400 and missing.json()["error"]["code"] == "CLI_NOT_FOUND"
    seed_cli(app)
    references = [upload(client, project_id, f"#{i:02x}0033")[0] for i in range(6)]
    exceeded = client.post(f"{API}/tasks", json={**payload, "inputs": {**payload["inputs"], "reference_image_asset_ids": references}})
    assert exceeded.status_code == 422 and exceeded.json()["error"]["code"] == "CLI_REFERENCE_LIMIT"
    with app.state.db.write() as conn:
        conn.execute("UPDATE cli_providers SET logged_in=0 WHERE id='codex'")
    rejected = client.post(f"{API}/tasks", json=payload)
    assert rejected.status_code == 400 and rejected.json()["error"]["code"] == "CLI_NOT_LOGGED_IN"
    seed_cli(app)

    async def logout(*_):
        raise ApiError(400, "CLI_NOT_LOGGED_IN", "登录状态已失效。")

    monkeypatch.setattr(task_manager, "generate_cli", logout)
    response = client.post(f"{API}/tasks", json=payload)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["execution_mode"] == "local_cli" and task["status"] == "failed"
    assert task["error_code"] == "CLI_NOT_LOGGED_IN"
    assert client.post(f"{API}/tasks", json=payload).json()["data"] == task


@pytest.mark.parametrize("complete", [True, False])
def test_cli_restart_does_not_resubmit_and_can_publish_finished_files(tmp_path, monkeypatch, complete):
    store = tmp_path / "storage"
    app = create_app(store)
    began = Event()
    calls = []

    async def interrupted(endpoint, inputs, references, targets):
        calls.append(True)
        for target in targets[:2 if complete else 1]:
            target.write_bytes(image_bytes("orange"))
        began.set()
        await asyncio.Event().wait()

    monkeypatch.setattr(task_manager, "generate_cli", interrupted)
    with TestClient(app) as client:
        pid = client.post(f"{API}/projects", json={"name": "恢复"}).json()["data"]["id"]
        live(client)
        seed_cli(app)
        payload = {**request(pid, batch_size=2), "model_id": "cli_codex"}
        task_id = client.post(f"{API}/tasks", json=payload).json()["data"]["id"]
        assert began.wait(timeout=4)
    with TestClient(create_app(store)) as client:
        task = await_task(client, task_id)
        assert calls == [True]
        if complete:
            assert task["status"] == "succeeded" and len(task["output_assets"]) == 2
        else:
            assert task["status"] == "failed" and task["error_code"] == "CLI_EXECUTION_FAILED"
            assert len(list((store / "outputs").iterdir())) == 0
        assert client.post(f"{API}/tasks", json=payload).json()["data"] == task


def test_detect_then_bind_template_to_fixture_cli_and_publish_local_file(client, project_id, tmp_path, monkeypatch):
    import sys
    from app.services.cli_runner import probe

    binary = tmp_path / "codex"
    pixels = image_bytes("purple")
    encoded = base64.b64encode(pixels).decode()
    binary.write_text(
        f"#!{sys.executable}\n"
        "import base64, pathlib, sys\n"
        "if sys.argv[1:] == ['login', 'status']:\n"
        "    print('Logged in using ChatGPT')\n"
        "elif 'exec' in sys.argv:\n"
        "    assert '--image' in sys.argv and '3:4' in sys.stdin.read()\n"
        f"    pathlib.Path('generated-1.png').write_bytes(base64.b64decode('{encoded}'))\n"
        "else:\n"
        "    sys.exit(2)\n",
        encoding="utf-8",
    )
    binary.chmod(0o700)

    async def fake_only(key, custom):
        if key == "codex" and custom == str(binary):
            return await probe(key, custom)
        return {"detected": False, "resolved_path": None, "logged_in": False, "status_message": "测试环境"}

    monkeypatch.setattr("app.routers.cli_providers.probe", fake_only)
    state = client.post(f"{API}/cli-providers/codex/detect", json={"custom_binary_path": str(binary)})
    assert state.is_success and state.json()["data"]["logged_in"]
    binding = client.put(f"{API}/templates/concept_generate/binding", json={
        "execution_mode": "local_cli", "model_id": "cli_codex",
    })
    assert binding.is_success, binding.text
    live(client)
    ref, _ = upload(client, project_id, "teal")
    payload = {**request(project_id, reference_image_asset_ids=[ref]), "template_id": "concept_generate"}
    response = client.post(f"{API}/tasks", json=payload)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded", task
    assert task["model_id"] == "cli_codex" and task["execution_mode"] == "local_cli"
    assert client.get(task["output_assets"][0]["url"]).content == pixels
    assert task["output_assets"][0]["parent_asset_id"] == ref
