"""Real DB/queue and role boundaries. External image services remain offline."""
import json
from copy import deepcopy

import httpx
import pytest

from app.services import task_manager
from app.services.comfy_client import ComfyClient
from test_tasks import FakeProvider, await_task, png
from test_vault_intake import upload_asset, submit
from test_vault_review import review, data

ADMIN = {"X-Actor-Role": "admin"}
MEMBER = {"X-Actor-Role": "member"}
API = "/api/v1"
LIST = API + "/templates"


def custom(mode="runninghub_workflow"):
    return {
        "name": "文化墙方案", "description": "提示词与风格图生成展廊", "category": "spatial",
        "execution_mode": mode, "target": "fixture-team",
        "fields": [
            dict(key="prompt", label="需求", type="textarea", nodeId="6", fieldName="text", required=True),
            dict(key="picture_3_asset_id", label="展厅参考", type="image", nodeId="7", fieldName="image"),
            dict(key="steps", label="步数", type="number", nodeId="2", fieldName="steps",
                 min=4, max=32, step=2, default=16),
            dict(key="strength", label="强度", type="slider", nodeId="3", fieldName="denoise",
                 min=0.1, max=1, step=0.05, default=0.45),
            dict(key="palette", label="色调", type="select", nodeId="8", fieldName="color",
                 options=["warm", "cold"], default="warm"),
            dict(key="tile", label="无缝", type="toggle", nodeId="8", fieldName="tile", default=False),
            dict(key="model", label="模型", type="text", nodeId="1", fieldName="name",
                 visible=False, default="only-on-server.safetensors"),
        ],
    }


def local():
    return dict(
        name="尺寸适配", category="graphic", target="http://127.0.0.1:8188", execution_mode="comfyui",
        graph={
            "1": {"class_type": "LoadImage", "inputs": {"image": "board.png"}},
            "2": {"class_type": "ImageScale", "inputs": {"image": ["1", 0], "width": 820,
                  "height": 520, "crop": "center", "upscale_method": "lanczos"}},
            "3": {"class_type": "SaveImage", "inputs": {"images": ["2", 0], "filename_prefix": "team"}},
        },
        output_node="3",
        fields=[
            dict(key="base_image_asset_id", label="原图", type="image", nodeId="1", fieldName="image",
                 required=True),
            dict(key="width", label="宽度", type="number", nodeId="2", fieldName="width", default=900),
            dict(key="method", label="算法", type="text", nodeId="2", fieldName="upscale_method",
                 default="area", visible=False),
        ],
    )


def create(client, spec):
    return data(client.post(LIST, json=spec, headers=ADMIN))


def send(client, pid, flow, inputs, key="req", **kwargs):
    return client.post(API + "/tasks", headers=MEMBER, json={
        "client_request_id": key, "project_id": pid, "template_id": flow["id"], "inputs": inputs, **kwargs,
    })


@pytest.mark.parametrize("actor", [{}, MEMBER, {"X-Actor-Role": "director"}])
def test_only_explicit_administrators_can_manage_workflows(client, actor):
    path = LIST + "/concept_generate"
    for result in (
        client.get(path + "/definition", headers=actor),
        client.post(LIST, json=custom(), headers=actor),
        client.put(path, json=custom(), headers=actor),
        client.delete(path + "?revision=1", headers=actor),
        client.post(path + "/restore", headers=actor),
    ):
        assert result.status_code == 403
    assert len(data(client.get(LIST))) == 4


def test_workflow_lifecycle_stale_edits_and_removed_form(client, project_id):
    first = create(client, custom())
    assert first["revision"] == 1 and first["custom_form"]
    path = LIST + "/" + first["id"]
    definition = data(client.get(path + "/definition", headers=ADMIN))
    assert definition["fields"][-1]["default"] == "only-on-server.safetensors"
    public = data(client.get(LIST, headers=MEMBER))[-1]
    assert len(public["ui_schema"]["fields"]) == 6
    assert "model" not in public["field_mappings"]
    assert "only-on-server" not in str(public)
    assert client.post(LIST, json=custom(), headers=ADMIN).status_code == 409
    assert client.put(path + "/binding", json={"execution_mode": "mock", "field_mappings": {}},
                      headers={"X-Actor-Role": "director"}).status_code == 409
    second = data(client.put(path, json=dict(definition, name="立面设计"), headers=ADMIN))
    assert second["name"] == "立面设计" and second["revision"] == 2
    assert client.put(path, json=definition, headers=ADMIN).status_code == 409
    assert client.delete(path + "?revision=1", headers=ADMIN).status_code == 409
    stale = send(client, project_id, first, {"prompt": "入口"}, expected_route={
        "execution_mode": "mock", "revision": 1,
    })
    assert stale.status_code == 409 and stale.json()["error"]["code"] == "GENERATION_ROUTE_CHANGED"
    assert data(client.delete(path + "?revision=2", headers=ADMIN))["id"] == first["id"]
    assert client.get(path + "/definition", headers=ADMIN).status_code == 404
    assert send(client, project_id, first, {"prompt": "入口"}).status_code == 404
    assert client.post(path + "/restore", headers=ADMIN).status_code == 404
    assert len(data(client.get(LIST))) == 4
    assert client.delete(LIST + "/free_create?revision=1", headers=ADMIN).status_code == 404


def test_builtin_edits_and_deletion_survive_restarts(client, app):
    path = LIST + "/white_model_render"
    old = data(client.get(path + "/definition", headers=ADMIN))
    assert old["execution_mode"] == "preserve"
    saved = data(client.put(path, headers=ADMIN, json=dict(old, description="先传平视白模")))
    app.state.db.initialize()
    assert data(client.get(LIST))[0]["description"] == "先传平视白模"
    changed = data(client.put(path, headers=ADMIN, json=dict(custom(), revision=saved["revision"])))
    assert changed["custom_form"] and not changed["builtin_routing"]
    data(client.delete(path + "?revision=" + str(changed["revision"]), headers=ADMIN))
    app.state.db.initialize()
    assert len(data(client.get(LIST))) == 3
    restored = data(client.post(path + "/restore", headers=ADMIN))
    assert restored["builtin_routing"] and not restored["custom_form"] and restored["name"] == old["name"]
    assert restored["revision"] > changed["revision"]
    assert client.post(path + "/restore?revision=1", headers=ADMIN).status_code == 409


def test_admin_must_publish_consistent_fields(client):
    def reject(**changes):
        r = client.post(LIST, headers=ADMIN, json=dict(custom(), **changes))
        assert r.status_code == 422, r.text

    fields = custom()["fields"]
    reject(fields=[])
    reject(fields=[fields[-1]])
    reject(fields=[*fields, dict(fields[0], key="other")])
    reject(fields=[*fields, dict(fields[0], nodeId="31")])
    reject(fields=[dict(fields[1], visible=False)])
    reject(fields=[dict(fields[0], fieldName="api_key")])
    reject(fields=[dict(fields[0], key="constructor")])
    reject(fields=[dict(fields[2], default=5)])
    reject(fields=[dict(fields[3], min=1, max=1)])
    reject(fields=[dict(fields[4], default="other")])
    reject(fields=[dict(fields[5], default=0)])
    reject(fields=[dict(fields[6], default=None), fields[0]])
    reject(name=" ")
    reject(cover_url="https://example.invalid/external.png")
    reject(target="https://example.invalid/workflow")
    reject(execution_mode="preserve", graph={}, fields=[], target="")
    reject(graph=local()["graph"])


def test_server_checks_designer_fields_even_in_mock_mode(client, project_id):
    t = create(client, custom())
    another = data(client.post(API + "/projects", json={"name": "另一个看板"}))
    foreign = upload_asset(client, another["id"])["id"]
    for invalid in ({"prompt": " "}, {"steps": True}, {"steps": "16"}, {"steps": -2}, {"steps": 7},
                    {"strength": 0.34}, {"tile": 0}, {"palette": "red"}, {"model": "overwrite"},
                    {"unknown": True}, {"reference_image_asset_ids": [{}]}, {"picture_3_asset_id": foreign}):
        result = send(client, project_id, t, {"prompt": "温暖的展廊", **invalid})
        assert result.status_code == 422, (result.text, invalid)
    assert send(client, project_id, t, {"prompt": "展廊"}, model_id="cli_codex").status_code == 422
    assert data(client.get(API + "/projects/" + project_id + "/tasks")) == []


@pytest.mark.parametrize("mode", ["runninghub_workflow", "runninghub_webapp"])
def test_runninghub_forwards_bound_image_typed_values_and_fixed_values(client, project_id, monkeypatch, mode):
    provider = FakeProvider()
    monkeypatch.setattr(task_manager, "RunningHubClient", lambda *_: provider)
    data(client.put(API + "/settings", json={"api_key": "fixture", "mock_mode": False}))
    flow = create(client, custom(mode))
    image = upload_asset(client, project_id)["id"]
    inputs = dict(picture_3_asset_id=image, prompt="带有洗墙灯的历史展廊", strength=0.35, tile=True)
    route = dict(execution_mode=mode, target_id="fixture-team", revision=flow["revision"])
    job = data(send(client, project_id, flow, inputs, expected_route=route))
    task = await_task(client, job["id"])
    assert task["status"] == "succeeded" and task["workflow_name"] == flow["name"]
    assert task["effective_inputs"]["steps"] == 16 and "model" not in task["effective_inputs"]
    assert provider.uploaded == [png()]
    (engine, target, sent), = provider.submissions
    assert (engine, target) == (mode, "fixture-team")
    assert {(n["nodeId"], n["fieldName"]): n["fieldValue"] for n in sent} == {
        ("6", "text"): inputs["prompt"], ("7", "image"): "remote-file.png", ("2", "steps"): 16,
        ("3", "denoise"): 0.35, ("8", "color"): "warm", ("8", "tile"): True,
        ("1", "name"): "only-on-server.safetensors",
    }
    pending = data(submit(client, task["output_asset_ids"][0]))
    assert "only-on-server" not in str(pending)
    item = data(review(client, pending["id"]))
    copies = data(client.post(API + "/vault/items/" + item["id"] + "/import-to-project",
                              json={"project_id": project_id, "action": "remix"}))
    assert copies["reference_assets"][0]["field"] == "picture_3"
    assert copies["reference_assets"][0]["asset"]["id"] != image
    data(client.delete(LIST + "/" + flow["id"] + "?revision=1", headers=ADMIN))
    assert data(send(client, project_id, flow, inputs))["id"] == task["id"]
    assert len(provider.submissions) == 1
    assert client.get(task["output_assets"][0]["url"]).content == png()
    assert data(client.get(API + "/tasks/" + task["id"]))["workflow_name"] == flow["name"]


def test_comfy_origins_graph_and_links_checked_before_save(client, monkeypatch):
    spec = local()
    monkeypatch.delenv("AIGC_COMFYUI_SERVERS", raising=False)
    team = "https://comfy.example.invalid/team"
    for target in ("file:///tmp", "http://127.0.0.1:8188?key=abc", "http://user@localhost", "http://localhost:99999",
                   "http://localhost.example.invalid", "http://127.0.0.1/../", team):
        assert client.post(LIST, headers=ADMIN, json=dict(spec, target=target)).status_code == 422, target
    for graph in ({"nodes": [], "links": []}, {"1": {}}, {},
                  {**spec["graph"], "4": {"class_type": "Foo", "inputs": {"token": ["404", 0]}}},
                  {**spec["graph"], "4": {"class_type": "Foo", "inputs": {"api_key": "private"}}}):
        assert client.post(LIST, headers=ADMIN, json=dict(spec, graph=graph)).status_code == 422
    for change in (dict(nodeId="2", fieldName="image"), dict(nodeId="999"), dict(type="toggle", default=True)):
        bad = deepcopy(spec)
        bad["fields"][1].update(change)
        assert client.post(LIST, headers=ADMIN, json=bad).status_code == 422
    assert client.post(LIST, headers=ADMIN, json=dict(spec, output_node="99")).status_code == 422
    monkeypatch.setenv("AIGC_COMFYUI_SERVERS", "http://test.invalid," + team + "/")
    published = create(client, dict(spec, target=team))
    assert "comfy.example" not in str(published) and "ImageScale" not in str(published)
    assert published["is_bound"] and published["model_id"] is None


@pytest.mark.parametrize("case", ["success", "missing_model", "timeout", "no_images", "bad_path"])
def test_direct_comfy_upload_submit_poll_download_or_fail_without_reissue(client, project_id, monkeypatch, case):
    requests = []

    def respond(request):
        url = request.url
        requests.append(url.path)
        assert "authorization" not in request.headers
        if url.path == "/upload/image":
            assert png() in request.content
            return httpx.Response(200, json={"name": "source.png", "subfolder": "frame-studio"})
        if url.path == "/prompt":
            content = json.loads(request.content)
            graph = content["prompt"]
            assert graph["1"]["inputs"]["image"] == "frame-studio/source.png"
            assert graph["2"]["inputs"] == {"image": ["1", 0], "width": 976, "height": 520,
                                              "crop": "center", "upscale_method": "area"}
            if case == "timeout":
                raise httpx.ReadTimeout("no receipt")
            if case == "missing_model":
                return httpx.Response(400, json={"node_errors": {"2": {"details": "private"}}})
            return httpx.Response(200, json={"prompt_id": "job-1"})
        if url.path == "/history/job-1":
            outputs = {"4": {"images": [{"filename": "other.png", "type": "output"}]}}
            if case != "no_images":
                outputs["3"] = {"images": [{"filename": "../bad" if case == "bad_path" else "art.png",
                                             "subfolder": "team/boards", "type": "output"}]}
            return httpx.Response(200, json={"job-1": {"status": {"completed": True}, "outputs": outputs}})
        assert url.path == "/view"
        assert dict(url.params) == {"filename": "art.png", "subfolder": "team/boards", "type": "output"}
        return httpx.Response(200, content=png())

    monkeypatch.setattr(task_manager, "ComfyClient", lambda url: ComfyClient(url, httpx.MockTransport(respond)))
    data(client.put(API + "/settings", json={"mock_mode": False}))
    flow = create(client, local())
    image = upload_asset(client, project_id)
    inputs = {"base_image_asset_id": image["id"], "width": 976}
    route = {"execution_mode": "comfyui", "revision": 1}
    initial = data(send(client, project_id, flow, inputs, expected_route=route))
    task = await_task(client, initial["id"])
    assert task["execution_mode"] == "comfyui" and task["effective_inputs"] == inputs
    assert "frame-studio/source" not in str(task) and "private" not in str(task)
    if case == "success":
        assert requests == ["/upload/image", "/prompt", "/history/job-1", "/view"]
        assert task["status"] == "succeeded" and task["remote_task_id"] == "job-1"
        assert client.get(task["output_assets"][0]["url"]).content == png()
    else:
        error = {"missing_model": "COMFYUI_VALIDATION", "timeout": "COMFYUI_UNCERTAIN"}
        assert task["status"] == "failed" and task["error_code"] == error.get(case, "COMFYUI_ERROR")
        assert task["output_assets"] == [] and "/view" not in requests
    assert data(send(client, project_id, flow, inputs))["id"] == initial["id"]
    assert requests.count("/prompt") == 1
