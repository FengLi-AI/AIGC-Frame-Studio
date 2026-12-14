import json

import httpx
import pytest

from app.services import mock_runner, task_manager
from app.services.runninghub_client import RunningHubClient
from app.services.runninghub_presets import WORKFLOW_IDS
from test_model_router import RecordedChannel, configure
from test_tasks import API, await_task, png


def upload(client, project):
    response = client.post(f"{API}/assets/upload", data={"project_id": project, "kind": "upload"},
                           files={"file": ("input.png", png(), "image/png")})
    assert response.is_success, response.text
    return response.json()["data"]["id"]


class Platform:
    """Keep every outbound request, including non-billable uploads and the final download."""
    def __init__(self):
        self.uploads = []
        self.creates = []

    def respond(self, request):
        path = request.url.path
        if path == "/task/openapi/upload":
            assert png() in request.content
            name = f"remote/input-{len(self.uploads)}.png"
            self.uploads.append(name)
            data = {"fileName": name}
        elif path == "/task/openapi/create":
            self.creates.append(json.loads(request.content))
            data = {"taskId": "remote-1"}
        elif path == "/task/openapi/outputs":
            data = [{"fileType": "png", "fileUrl": "https://cdn.example/output.png", "chargedPoint": "1"}]
        elif path == "/output.png":
            assert request.method == "GET" and "Authorization" not in request.headers
            return httpx.Response(200, content=png())
        else:
            pytest.fail(f"unexpected upstream operation {path}")
        return httpx.Response(200, json={"code": 0, "data": data})


@pytest.fixture
def platform(client, monkeypatch):
    platform = Platform()
    transport = httpx.MockTransport(platform.respond)
    monkeypatch.setattr(task_manager, "RunningHubClient",
                        lambda base, key: RunningHubClient(base, key, transport=transport))
    saved = client.put(f"{API}/settings", json={"mock_mode": False, "api_key": "local-test-key"})
    assert saved.is_success
    return platform


@pytest.mark.parametrize("template, controls, image_fields, code, prompt_field", [
    ("concept_generate", {"style_image_asset_id": ""}, [], "WF1", ("112", "text")),
    ("concept_generate", {"denoise": 0.76}, ["reference_image_asset_id"], "WF1B", ("112", "text")),
    ("graphic_asset_icon", {"style": "3D 渲染"}, [], "WF2", ("488", "text")),
    ("white_model_render", {"resolution": "2k"}, ["base_image_asset_id", "style_image_asset_id"], "WF3A", ("17", "prompt")),
    ("white_model_render", {"engine": "opensource", "style_weight": 1.13},
     ["base_image_asset_id", "style_image_asset_id"], "WF3B", ("99", "text")),
    ("image_refine_inpaint", {"mode": "edit"}, ["base_image_asset_id"], "WF4A", ("4", "prompt")),
    ("image_refine_inpaint", {"mode": "upscale", "new_resolution": "3840"}, ["base_image_asset_id"], "WF4B", None),
])
def test_registered_workflows_over_public_task_api(
    client, project_id, platform, monkeypatch, template, controls, image_fields, code, prompt_field
):
    translations = []

    async def translate(text):
        translations.append(text)
        return "a glass exhibition hall"

    monkeypatch.setattr(task_manager, "translate_prompt", translate)
    inputs = {**controls, **{field: upload(client, project_id) for field in image_fields}}
    if prompt_field:
        inputs["prompt"] = "玻璃展厅"
    payload = {"client_request_id": "req-" + code, "project_id": project_id, "template_id": template, "inputs": inputs}
    response = client.post(f"{API}/tasks", json=payload)
    assert response.is_success, response.text
    initial = response.json()["data"]
    assert initial["workflow_code"] == code
    assert 0 < initial["effective_inputs"]["seed"] < 2**53
    task = await_task(client, initial["id"])
    assert task["status"] == "succeeded", task["error_message"]
    assert task["inputs"] == inputs
    assert task["effective_inputs"] == initial["effective_inputs"]
    assert task["runninghub_id"] == WORKFLOW_IDS[code]
    assert client.get(task["output_assets"][0]["url"]).content == png()
    assert client.post(f"{API}/tasks", json=payload).json()["data"]["id"] == initial["id"]
    assert len(platform.creates) == 1 and len(platform.uploads) == len(image_fields)
    request = platform.creates[0]
    assert request["workflowId"] == WORKFLOW_IDS[code]
    nodes = {(n["nodeId"], n["fieldName"]): n["fieldValue"] for n in request["nodeInfoList"]}
    assert all(type(v) is str for v in nodes.values())
    assert sorted(v for (_, field), v in nodes.items() if field == "image") == sorted(platform.uploads)
    assert [v for (_, field), v in nodes.items() if field in ("noise_seed", "seed")] == [str(task["effective_inputs"]["seed"])]
    assert translations == (["玻璃展厅"] if code in ("WF1", "WF1B", "WF3B") else [])
    if prompt_field:
        assert task["submitted_prompt"] == nodes[prompt_field]
        if translations:
            assert task["submitted_prompt"] == "a glass exhibition hall"
        else:
            assert "玻璃展厅" in task["submitted_prompt"]
    else:
        assert task["submitted_prompt"] is None


def test_preset_rejects_unconsumed_image_before_remote_upload(client, project_id, platform):
    response = client.post(f"{API}/tasks", json={
        "project_id": project_id, "client_request_id": "extra", "template_id": "graphic_asset_icon",
        "inputs": {"prompt": "灯笼", "base_image_asset_id": upload(client, project_id)},
    })
    assert response.status_code == 422 and not platform.uploads and not platform.creates


@pytest.mark.parametrize("translation", [None, "未翻译的画面描述", "English poster，满桌旧书", ""])
def test_wf1_does_not_spend_on_untranslated_prompt(client, project_id, platform, monkeypatch, translation):
    for field in ("BASE_URL", "MODEL", "API_KEY"):
        monkeypatch.delenv("AIGC_TRANSLATION_" + field, raising=False)
    if translation is not None:
        async def translate(text):
            return translation
        monkeypatch.setattr(task_manager, "translate_prompt", translate)
    request = dict(project_id=project_id, template_id="concept_generate", client_request_id="raw-zh",
                   inputs=dict(prompt="旧书在木桌上拼成换字", aspect_ratio="3:4"))
    result = client.post(f"{API}/tasks", json=request)
    assert result.is_success
    task = await_task(client, result.json()["data"]["id"])
    assert task["status"] == "failed" and task["error_code"] == "WF1_ENGLISH_REQUIRED"
    assert "未提交" in task["error_message"]
    assert task["remote_task_id"] is None and task["submitted_prompt"] is None and not task["cost_info"]
    assert client.post(f"{API}/tasks", json=request).json()["data"]["id"] == task["id"]
    assert not platform.creates and not platform.uploads


def test_wf1_english_prompt_reaches_correct_node_unchanged(client, project_id, platform):
    prompt = "An overhead photograph of old book spines on a long wooden table. Clear space at top."
    response = client.post(f"{API}/tasks", json=dict(project_id=project_id, template_id="concept_generate",
                           client_request_id="book-cover", inputs=dict(prompt=prompt, aspect_ratio="3:4")))
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded" and task["submitted_prompt"] == prompt
    assert len(platform.creates) == 1
    nodes = {(n["nodeId"], n["fieldName"]): n["fieldValue"] for n in platform.creates[0]["nodeInfoList"]}
    assert nodes["112", "text"] == prompt and nodes["103", "batch_size"] == "1"


def test_direct_commercial_and_mock_accept_visible_preset_form_without_submitting_rh(client, project_id, platform, monkeypatch):
    recorder = RecordedChannel()
    monkeypatch.setattr(task_manager, "CommercialClient", recorder.connect)
    reference = upload(client, project_id)
    configure(client, "commercial")
    payload = {
        "project_id": project_id, "client_request_id": "override", "template_id": "concept_generate",
        "model_id": "commercial", "inputs": {"prompt": "未来城市", "style_image_asset_id": reference, "denoise": 0.6},
    }
    initial = client.post(f"{API}/tasks", json=payload)
    assert initial.is_success, initial.text
    task = await_task(client, initial.json()["data"]["id"])
    assert task["status"] == "succeeded" and task["execution_mode"] == "model_api"
    assert len(recorder.generations) == 1 and not platform.uploads and not platform.creates
    assert task["workflow_code"] is None and task["submitted_prompt"] is None
    assert task["inputs"] == payload["inputs"] and "denoise" not in task["effective_inputs"]
    assert "aspect_ratio" not in task["effective_inputs"]
    payload["client_request_id"] = "nondefault"
    payload["inputs"]["denoise"] = 0.75
    assert client.post(f"{API}/tasks", json=payload).status_code == 422 and len(recorder.generations) == 1
    assert client.put(f"{API}/settings", json={"mock_mode": True}).is_success
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0.001)
    payload["client_request_id"] = "mock"
    initial = client.post(f"{API}/tasks", json=payload)
    assert initial.is_success, initial.text
    task = await_task(client, initial.json()["data"]["id"])
    assert task["execution_mode"] == "mock" and task["status"] == "succeeded"
    assert task["workflow_code"] is None and not platform.creates and len(recorder.generations) == 1


def test_queued_preset_keeps_original_route_seed_and_confirmed_task_across_two_restarts(tmp_path, monkeypatch):
    import asyncio
    from threading import Event

    from fastapi.testclient import TestClient
    from app.main import create_app

    store = tmp_path / "storage"
    platform = Platform()
    polling = Event()
    translations = []
    wait_for_restart = True

    async def translate(text):
        translations.append(text)
        return "Original translated prompt"

    async def hold_first_poll(request):
        if request.url.path == "/task/openapi/outputs" and wait_for_restart:
            polling.set()
            await asyncio.Event().wait()
        return platform.respond(request)

    transport = httpx.MockTransport(hold_first_poll)
    monkeypatch.setattr(task_manager, "RunningHubClient",
                        lambda base, key: RunningHubClient(base, key, transport=transport))
    monkeypatch.setattr(task_manager, "translate_prompt", translate)
    first_app = create_app(store)
    monkeypatch.setattr(first_app.state.manager, "_schedule", lambda _: None)
    with TestClient(first_app) as client:
        project = client.post(f"{API}/projects", json={"name": "排队恢复"}).json()["data"]["id"]
        assert client.put(f"{API}/settings", json={"mock_mode": False, "api_key": "test-only"}).is_success
        payload = {
            "client_request_id": "stable", "project_id": project, "template_id": "concept_generate",
            "inputs": {"prompt": "喷泉广场", "style_image_asset_id": upload(client, project)},
        }
        task = client.post(f"{API}/tasks", json=payload).json()["data"]
        assert task["workflow_code"] == "WF1B"
        response = client.put(f"{API}/templates/concept_generate/binding", json={
            "execution_mode": "runninghub_workflow", "runninghub_id": "future-workflow", "field_mappings": {},
        })
        assert response.is_success
    with TestClient(create_app(store)) as client:
        assert polling.wait(timeout=5)
        mid = client.get(f"{API}/tasks/{task['id']}").json()["data"]
        assert mid["remote_task_id"] == "remote-1" and mid["submitted_prompt"] == "Original translated prompt"
        assert mid["effective_inputs"]["seed"] == task["effective_inputs"]["seed"]
    wait_for_restart = False
    with TestClient(create_app(store)) as client:
        result = await_task(client, task["id"])
        assert result["status"] == "succeeded" and result["workflow_code"] == "WF1B"
        assert client.get(result["output_assets"][0]["url"]).content == png()
        assert client.post(f"{API}/tasks", json=payload).json()["data"] == result
    assert translations == ["喷泉广场"]
    assert len(platform.uploads) == 1 and len(platform.creates) == 1
    assert platform.creates[0]["workflowId"] == WORKFLOW_IDS["WF1B"]


def test_updated_icon_form_uses_transparent_intent_on_commercial_override(client, project_id, platform, monkeypatch):
    import base64
    from app.services.commercial_client import CommercialClient

    requests = []

    def relay(request):
        requests.append(json.loads(request.content))
        return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(png()).decode()}]})

    monkeypatch.setattr(task_manager, "CommercialClient",
                        lambda config: CommercialClient(config, transport=httpx.MockTransport(relay)))
    configure(client, "direct", model_name="gpt-image-1")
    response = client.post(f"{API}/tasks", json={
        "project_id": project_id, "client_request_id": "transparent", "template_id": "graphic_asset_icon",
        "model_id": "direct", "inputs": {"prompt": "节日灯笼", "style": "扁平 Icon", "aspect_ratio": "1:1"},
    })
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded"
    assert task["effective_inputs"]["background"] == "尝试抠图透明底"
    assert task["workflow_code"] is None and not platform.creates
    assert len(requests) == 1 and requests[0]["background"] == "transparent"
    assert "纯白底" not in requests[0]["prompt"]
