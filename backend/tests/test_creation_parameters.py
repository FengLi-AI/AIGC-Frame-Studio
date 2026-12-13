import base64
from io import BytesIO
import json

import httpx
import pytest
from PIL import Image

from app.services import mock_runner, task_manager
from app.services.commercial_client import CommercialClient
from test_model_router import configure
from test_tasks import API, await_task


@pytest.mark.parametrize("tier,ratio,expected", [
    (None, "16:9", (2048, 1152)),
    ("1K", "3:4", (768, 1024)),
    ("4K", "9:16", (2304, 4096)),
])
def test_free_create_snapshots_resolution_and_serves_matching_mock_image(client, project_id, monkeypatch, tier, ratio, expected):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    user_inputs = {"prompt": "展厅采光", "aspect_ratio": ratio}
    if tier:
        user_inputs["resolution"] = tier
    body = {"project_id": project_id, "template_id": "free_create", "client_request_id": "free-size", "inputs": user_inputs}
    response = client.post(API + "/tasks", json=body)
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded" and task["inputs"] == user_inputs
    assert task["effective_inputs"]["resolution"] == (tier or "2K")
    asset = task["output_assets"][0]
    assert (asset["width"], asset["height"]) == expected
    with Image.open(BytesIO(client.get(asset["url"]).content)) as saved:
        assert saved.size == expected
    retry = client.post(API + "/tasks", json={**body, "inputs": {**user_inputs, "resolution": "1K"}})
    assert retry.json()["data"] == task


@pytest.mark.parametrize("invalid", ["8K", "2k", "", None, 2, {"tier": "2K"}])
def test_invalid_free_resolution_fails_before_enqueuing(client, project_id, invalid):
    body = {"project_id": project_id, "template_id": "free_create", "client_request_id": "invalid-size",
            "inputs": {"prompt": "产品海报", "resolution": invalid}}
    response = client.post(API + "/tasks", json=body)
    assert response.status_code == 422 and response.json()["error"]["code"] == "INVALID_RESOLUTION"
    assert client.get(f"{API}/projects/{project_id}/tasks").json()["data"] == []


def test_global_commercial_task_keeps_requested_tier_and_actual_native_dimensions(client, monkeypatch):
    submitted_sizes = []
    content = BytesIO()
    Image.new("RGB", (1536, 1024)).save(content, format="PNG")
    pixels = content.getvalue()

    def provider(request):
        submitted_sizes.append(json.loads(request.content)["size"])
        return httpx.Response(200, json={"data": [{"b64_json": base64.b64encode(pixels).decode()}]})

    monkeypatch.setattr(task_manager, "CommercialClient",
                        lambda config: CommercialClient(config, transport=httpx.MockTransport(provider)))
    configure(client, "fixed", model_name="gpt-image-1", provider_type="openai_images")
    assert client.put(API + "/settings", json={"mock_mode": False}).is_success
    body = {"project_id": "creation_stream", "template_id": "free_create", "client_request_id": "native-size",
            "model_id": "fixed", "inputs": {"prompt": "展馆", "resolution": "4K", "aspect_ratio": "16:9"}}
    first = client.post(API + "/tasks", json=body)
    assert first.is_success, first.text
    task = await_task(client, first.json()["data"]["id"])
    assert task["status"] == "succeeded" and task["effective_inputs"]["resolution"] == "4K"
    assert task["effective_inputs"]["aspect_ratio"] == "16:9"
    asset = task["output_assets"][0]
    assert (asset["width"], asset["height"]) == (1536, 1024)
    assert client.get(asset["url"]).content == pixels
    assert client.get(API + "/creation/tasks").json()["data"] == [task]
    assert client.post(API + "/tasks", json=body).json()["data"] == task
    assert submitted_sizes == ["1536x1024"]


@pytest.mark.parametrize("prompt,refs,template", [
    ("把线稿转成商业展厅效果图", True, "white_model_render"),
    ("竖版学术海报，右侧一块钴蓝色建筑线稿，下半部三栏排版", False, None),
    ("博物馆的海报，边角用金色艺术图标装饰", False, None),
    ("把海报上方标题替换成城市之光", True, "image_refine_inpaint"),
    ("海报用的透明底贴纸", False, "graphic_asset_icon"),
    ("人文走廊的校史文化墙，暖色木饰面", False, "concept_generate"),
    ("做三枚透明底导览 Icon", False, "graphic_asset_icon"),
    ("把地板替换成木饰面", True, "image_refine_inpaint"),
    ("博物馆序厅的空间方案", False, "concept_generate"),
    ("参考这组照片设计展台", True, "white_model_render"),
    ("Photograph a silicon chip", False, None),
    ("", False, None),
])
def test_local_template_recommendation(client, prompt, refs, template):
    body = {"prompt": prompt, "has_reference_images": refs}
    result = client.post(API + "/prompts/recommend-template", json=body)
    assert result.json() == {"ok": True, "data": {"template_id": template}}

@pytest.mark.parametrize("expected", [
    {"execution_mode": "mock"},
    {"execution_mode": "model_api", "target_id": "previous"},
    {"execution_mode": "local_cli", "target_id": "fixed"},
])
def test_changed_provider_is_refused_before_creating_a_task(client, project_id, expected):
    configure(client, "fixed")
    client.put(API + "/settings", json={"mock_mode": False}).raise_for_status()
    body = {"project_id": project_id, "template_id": "free_create", "client_request_id": "stale-tab",
            "inputs": {"prompt": "明亮的展厅入口"}, "expected_route": expected}
    response = client.post(API + "/tasks", json=body)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "GENERATION_ROUTE_CHANGED"
    assert client.get(f"{API}/projects/{project_id}/tasks").json()["data"] == []


def test_workflow_cannot_be_rebound_between_quote_and_click(client, project_id):
    client.put(API + "/settings", json={"api_key": "offline-only", "mock_mode": False}).raise_for_status()
    body = {"project_id": project_id, "template_id": "concept_generate", "client_request_id": "stale-workflow",
            "inputs": {"prompt": "中庭快闪店"},
            "expected_route": {"execution_mode": "runninghub_workflow", "target_id": "outdated-binding"}}
    response = client.post(API + "/tasks", json=body)
    assert response.status_code == 409, response.text
    assert response.json()["error"]["code"] == "GENERATION_ROUTE_CHANGED"
    assert client.get(f"{API}/projects/{project_id}/tasks").json()["data"] == []


def test_existing_request_id_takes_priority_over_new_quote(client, project_id, monkeypatch):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    body = {"project_id": project_id, "template_id": "concept_generate", "client_request_id": "same-receipt",
            "inputs": {"prompt": "导视图标"}, "expected_route": {"execution_mode": "mock", "target_id": None}}
    task = client.post(API + "/tasks", json=body).json()["data"]
    assert await_task(client, task["id"])["status"] == "succeeded"
    client.put(API + "/settings", json={"api_key": "offline-only", "mock_mode": False}).raise_for_status()
    repeated = client.post(API + "/tasks", json={**body, "expected_route": {"execution_mode": "model_api",
                                                                          "target_id": "new-model"}})
    assert repeated.json()["data"]["id"] == task["id"]
    assert len(client.get(f"{API}/projects/{project_id}/tasks").json()["data"]) == 1
