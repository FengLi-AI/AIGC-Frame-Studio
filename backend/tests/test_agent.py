"""No cloud credentials or provider traffic. Exercise the whole Frame HTTP adapter."""
import asyncio
import io
import json
import os
import time
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import SimpleNamespace
from zipfile import ZipFile

import httpx
import pytest
from PIL import Image

from app.agent import dify, plans
from app.agent.config import CLOUD
from app.agent.schema import dump
from app.routers.agent import TurnStream
from app.services import mock_runner

BASE = "/api/v1"
KEY = "app-local-offline-test"
CONFIG = BASE + "/agent/config"
MEMBER = {"X-Actor-Role": "member"}


def project(pid):
    return BASE + "/projects/" + pid


def path(pid):
    return project(pid) + "/agent"


def png():
    output = io.BytesIO()
    Image.new("RGBA", (80, 50), "#00ffaa").save(output, "PNG")
    return output.getvalue()


def picture(client, pid, node="node-A", revision=0):
    data = client.post(BASE+"/assets/upload", data={"project_id": pid, "kind": "upload"},
                       files={"file": ("test.png", png())}).json()["data"]
    ref = {"node_id": node, "asset_id": data["id"]}
    state = {"expected_revision": revision, "nodes": [{"id": node, "asset_id": data["id"], "title": "版式"}],
             "viewport": {}, "edges": []}
    assert client.put(project(pid)+"/canvas", json=state).is_success
    return ref


def item(key="job", refs=None):
    return dict(id=key, title="样例草案", purpose="排版", route_type="template" if refs else "model",
                template_id="image_refine_inpaint" if refs else None, model_id=None if refs else "frame_preview",
                route_reason="模拟", prompt="小一点", aspect_ratio="16:10", batch_size=2,
                reference_node_ids=refs or [], enabled=True)


def card(*items):
    data = dict(status="draft", plan_id="external", plan_title="服务端计划", summary="等待确认", items=items)
    return plans.FENCE + "plan_card\n" + dump(data) + "\n" + plans.FENCE


def events(response):
    assert response.is_success, response.text
    assert response.headers["content-type"].startswith("text/event-stream")
    return [(e.split("\n", 1)[0][7:], json.loads(e.split("\ndata: ", 1)[1]))
            for e in response.text.split("\n\n") if e]


@pytest.fixture
def cloud(client, monkeypatch):
    state = SimpleNamespace(requests=[], uploads=[], answer="这是正文", status=200, kind="", wait=None,
                            conversation="demo", mode="advanced-chat", started=Event())

    async def handler(r):
        assert r.url.host == "api.dify.ai" and r.url.scheme == "https"
        assert r.headers["Authorization"].startswith("Bearer app-")
        if state.status != 200:
            return httpx.Response(state.status, json={"code": state.kind, "message": KEY})
        if r.url.path == "/v1/info":
            return httpx.Response(200, json={"mode": state.mode, "name": "Frame"})
        if r.url.path == "/v1/parameters":
            return httpx.Response(200, json={"file_upload": {"enabled": True},
                    "user_input_form": [{"text-input": {"variable": k}} for k in dify.INPUTS]})
        if r.url.path == "/v1/files/upload":
            state.uploads.append(r.content)
            return httpx.Response(201, json={"id": "up-"+str(len(state.uploads))})
        assert r.url.path == "/v1/chat-messages"
        body = json.loads(r.content)
        state.requests.append(body)
        state.started.set()
        if state.wait:
            await asyncio.wait_for(asyncio.to_thread(state.wait.wait, 3), 4)
        if state.kind == "timeout":
            raise httpx.ReadTimeout(KEY)
        answer = state.answer[len(state.requests)-1] if isinstance(state.answer, list) else state.answer
        pieces = [
            dict(event="workflow_started", conversation_id=state.conversation),
            dict(event="node_started", data={"title": "联网查证案例", "inputs": {"secret": KEY}}),
            dict(event="agent_thought", thought=KEY),
            dict(event="message", answer="<think>internal "),
            dict(event="message", answer="only</think>"+answer[:7]),
            dict(event="message", answer=answer[7:]),
        ]
        if state.kind == "replace":
            pieces.append(dict(event="message_replace", answer="已修订"))
        if state.kind == "failed":
            pieces.append(dict(event="workflow_finished", data=dict(status="failed", error=KEY)))
        if state.kind == "error":
            pieces.append(dict(event="error", status=429, message=KEY))
        if state.kind != "cut":
            pieces.append(dict(event="message_end", metadata={"billing": KEY}))
        stream = "event: ping\n\n" + "".join("data: "+dump(p)+"\r\n\r\n" for p in pieces)
        return httpx.Response(200, text=stream, headers={"content-type": "text/event-stream"})

    class Offline(httpx.AsyncClient):
        def __init__(self, *args, **kwargs):
            super().__init__(*args, **kwargs, transport=httpx.MockTransport(handler))

    monkeypatch.setattr(httpx, "AsyncClient", Offline)
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", .001)
    assert client.put(CONFIG, json={"dify_api_key": KEY}).is_success
    return state


def test_config_is_admin_only_and_private(client, app, project_id, monkeypatch):
    assert client.get(CONFIG, headers=MEMBER).status_code == 403
    assert client.put(CONFIG, json={"dify_api_key": KEY}, headers=MEMBER).status_code == 403
    assert client.post(BASE+"/agent/test", headers=MEMBER).status_code == 403
    r = client.post(path(project_id)+"/chat", json={"message":"hi"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "DIFY_NOT_CONFIGURED"
    assert client.put(CONFIG, json={"dify_base_url":"https://untrusted.invalid/v1","dify_api_key":KEY}).status_code == 422
    r = client.put(CONFIG, json={"dify_api_key": KEY})
    assert KEY not in r.text and KEY not in client.get(CONFIG).text
    file = app.state.storage / "agent.json"
    if os.name == "posix":
        assert file.stat().st_mode & 0o777 == 0o600
    mask = r.json()["data"]["dify_api_key"]
    assert client.put(CONFIG, json={"dify_api_key": mask}).is_success
    assert app.state.agent_config.get().key == KEY
    assert client.get("/agent.json").status_code == 404
    assert client.get("/storage/agent.json").status_code == 404
    custom = "https://office.invalid/v1"
    monkeypatch.setenv("AIGC_DIFY_BASE_URL", custom)
    for key in ("", KEY, mask):
        r = client.put(CONFIG, json={"dify_base_url": custom,"dify_api_key":key})
        assert r.status_code == 422 and KEY not in r.text
    assert client.get(CONFIG).json()["data"]["dify_base_url"] == CLOUD
    assert client.put(CONFIG, json={"clear_key":True}).is_success
    assert not app.state.agent_config.get().key


def test_connection_rejects_wrong_app(client, cloud):
    data = client.post(BASE+"/agent/test").json()["data"]
    assert data["file_upload"] and data["connected"] and data["app_name"] == "Frame"
    cloud.mode = "workflow"
    assert client.post(BASE+"/agent/test").status_code == 422


def test_two_turns_scope_and_local_replay(client, cloud, project_id):
    p = path(project_id)
    other = path(client.post(BASE+"/projects", json={"name":"other"}).json()["data"]["id"])
    body = {"client_request_id": "t1", "message":"给我两个方向"}
    result = client.post(p+"/chat", json=body, headers=MEMBER)
    data = events(result)
    assert data[-2] == ("delta", {"text":"这是正文"})
    assert [v["phase"] for k,v in data if k == "status"] == ["connecting","research"]
    assert "internal" not in result.text and KEY not in result.text and "think" not in result.text
    assert events(client.post(p+"/chat", json=body)) == data[-2:]
    assert len(cloud.requests) == 1
    assert client.post(p+"/chat", json={**body, "message":"修改"}).status_code == 409
    cloud.kind = "replace"
    assert events(client.post(p+"/chat",json={"message":"第二个"}))[-2][1]["text"] == "已修订"
    assert cloud.requests[-1]["conversation_id"] == "demo"
    history = client.get(p+"/messages")
    assert KEY not in history.text
    assert [m["role"] for m in history.json()["data"]] == ["user", "assistant"] * 2
    assert client.get(other+"/messages").json()["data"] == []
    assert events(client.post(other+"/chat",json=body))[-1][0] == "done"
    assert not cloud.requests[-1]["conversation_id"]
    assert cloud.requests[-1]["user"] != cloud.requests[0]["user"]
    assert client.put(CONFIG,json={"dify_api_key":"app-alternate-test"}).is_success
    assert events(client.post(p+"/chat",json={"message":"新应用"}))[-1][0] == "done"
    assert cloud.requests[-1]["conversation_id"] == ""
    assert client.post(p+"/reset").is_success
    assert not client.get(p+"/messages").json()["data"]
    assert events(client.post(p+"/chat",json=body))[-1][0] == "done"
    assert cloud.requests[-1]["conversation_id"] == ""


@pytest.mark.parametrize("kind,status,code",[
    ("cut",200,"DIFY_UPSTREAM"), ("failed",200,"DIFY_UPSTREAM"), ("timeout",200,"DIFY_TIMEOUT"),
    ("error",200,"DIFY_LIMIT"), ("unauthorized",401,"DIFY_ACCESS"), ("",429,"DIFY_LIMIT"),
    ("conversation_not_exists",404,"DIFY_CONVERSATION"), ("file_too_large",413,"DIFY_FILE"),
])
def test_stream_fails_closed(client, app, project_id, cloud, kind, status, code):
    cloud.kind,cloud.status = kind,status
    p = path(project_id)
    result = client.post(p+"/chat", json={"message":"test"})
    assert events(result)[-1][1]["code"] == code
    assert all(name not in result.text for name in (KEY,"这是正文","internal","event: done"))
    assert not app.state.agent_busy
    assert not client.get(p+"/messages").json()["data"]


def test_lock_and_cross_project_concurrency(client, project_id, cloud):
    p = path(project_id)
    other = path(client.post(BASE+"/projects", json={"name":"second"}).json()["data"]["id"])
    cloud.wait = Event()
    gate = cloud.wait
    with ThreadPoolExecutor(1) as pool:
        running=pool.submit(client.post,p+"/chat",json={"message":"参考案例"})
        try:
            assert cloud.started.wait(2)
            assert client.post(p+"/chat",json={"message":"不重复"}).status_code == 409
            assert client.post(p+"/reset").status_code == 409
            assert client.delete(project(project_id)).status_code == 409
            cloud.wait = None
            assert events(client.post(other+"/chat",json={"message":"并发"}))[-1][0]=="done"
        finally:
            gate.set()
        assert events(running.result())[-1][0] == "done"


def test_stream_disconnect_releases_lock():
    async def run():
        busy = set()
        async def cancelled(*_):
            raise asyncio.CancelledError
        response = TurnStream(iter(["data"]),{},busy,"pid")
        assert busy
        with pytest.raises(asyncio.CancelledError):
            await response({"type":"http","asgi":{"spec_version":"2.4"}},cancelled,cancelled)
        assert busy == set()
    asyncio.run(run())



def test_attachment_scoping_cleanup_and_type_validation(client, app, cloud, project_id):
    p = path(project_id)
    other = path(client.post(BASE+"/projects",json={"name":"other"}).json()["data"]["id"])
    def upload(name,data):
        return client.post(p+"/attachments",files={"file":(name,data)})
    for name,data in [("no.png",b"not PNG"),("no.jpg",png()),("a.txt",b"\0bytes"),
                      ("a.doc",b"file"),("no.pdf",png()),("no.pptx",b"zip")]:
        assert upload(name,data).status_code == 422
    assert upload("empty.txt",b"").status_code == 413
    out = io.BytesIO()
    with ZipFile(out,"w") as slides:
        slides.writestr("[Content_Types].xml","<Types/>")
        slides.writestr("ppt/presentation.xml","<p:presentation/>")
    a = upload("本地标题.png", png()).json()["data"]
    b = upload("本地演示.pptx",out.getvalue()).json()["data"]
    c = upload("报告.pdf",b"%PDF-1.6\ntest").json()["data"]
    assert a["kind"]=="image" and b["kind"]=="pptx" and c["kind"]=="pdf"
    assert client.get(a["preview_url"]).content==png() and b["preview_url"] is None
    assert client.get(other+"/attachments/"+a["attachment_id"]+"/preview").status_code==404
    body = {"attachment_ids":[a["attachment_id"],b["attachment_id"]]}
    assert client.post(other+"/chat",json=body).status_code==404
    assert not cloud.uploads
    assert events(client.post(p+"/chat",json=body))[-1][0]=="done"
    assert len(cloud.uploads)==2
    assert b"attachment-1.png" in cloud.uploads[0] and "本地标题".encode() not in cloud.uploads[0]
    req=cloud.requests[0]
    assert req["user"].encode() in cloud.uploads[1]
    assert [f["type"] for f in req["files"]]==["image","document"]
    assert all(f["transfer_method"]=="local_file" for f in req["files"])
    assert len(client.get(p+"/messages").json()["data"][0]["attachments"])==2
    folder = app.state.storage/"agent_files"
    assert len(list(folder.iterdir()))==3
    assert client.post(p+"/reset").is_success
    assert not list(folder.iterdir())
    assert client.get(a["preview_url"]).status_code==404
    assert upload("new.txt","测试".encode()).is_success
    assert client.delete(project(project_id)).is_success
    assert not list(folder.iterdir())


def test_coordinates_and_only_explicit_current_references(client,project_id,cloud):
    p=path(project_id)
    other=path(client.post(BASE+"/projects",json={"name":"other"}).json()["data"]["id"])
    ref=picture(client,project_id)
    marker={"x":.84,"y":.73,"index":1,"label":"角标"}
    for invalid in (dict(marker,x=1.1),dict(marker,y=-.1),dict(marker,index=0)):
        assert client.post(p+"/chat",json={"references":[dict(ref,markers=[invalid])]}).status_code==422
    assert client.post(p+"/chat",json={"references":[ref,ref]}).status_code==422
    assert client.post(p+"/chat",json={"references":[ref],"attachment_ids":["1","2","3"]}).status_code==422
    for target,payload in [(p,dict(ref,asset_id="stale")),(other,ref)]:
        assert client.post(target+"/chat",json={"references":[payload]}).status_code==409
    assert not cloud.uploads
    msg="看看这张图，不要联网或出图。"
    response=client.post(p+"/chat",json={"message":msg,"references":[dict(ref,markers=[marker])]})
    assert events(response)[-1][0]=="done"
    req=cloud.requests[0]
    assert "右下" in req["query"] and "不要联网，也不要出图" in req["query"]
    assert json.loads(req["inputs"]["selected_canvas_nodes"])[0]["markers"]==[marker]
    assert set(req["inputs"])==dify.INPUTS
    assert KEY not in dump(req) and "runninghub_id" not in dump(req)
    assert client.get(p+"/messages").json()["data"][0]["content"]==msg
    assert events(client.post(p+"/chat",json={"message":"继续"}))[-1][0]=="done"
    assert len(cloud.uploads)==1 and not cloud.requests[-1]["files"]
    assert cloud.requests[-1]["inputs"]["selected_canvas_nodes"]=="[]"


def get_plan(client, pid, query="先给出图计划", **kw):
    p=path(pid)
    response=client.post(p+"/chat",json={"message":query,**kw})
    assert "think" not in response.text and plans.FENCE not in response.text
    data=events(response)
    assert data[-2][0]=="plan_card" and data[-1][0]=="done", data
    plan=data[-2][1]["plan"]
    assert plan["plan_id"]!="external"
    return p+"/plans/"+plan["plan_id"]+"/execute", {"client_request_id":"approval","items":plan["items"]}


def test_marked_plan_confirmation_and_retry(client, cloud, project_id):
    pid=project_id
    ref=picture(client,pid)
    cloud.answer=card(item(refs=[ref["node_id"]]))
    endpoint,body=get_plan(client,pid,"只做一张16:10的改图，先给出图计划",references=[ref])
    assert body["items"][0]["batch_size"]==1
    other=client.post(BASE+"/projects",json={"name":"other"}).json()["data"]["id"]
    assert client.post(endpoint.replace(pid,other),json=body).status_code==404
    for patch in [{"reference_node_ids":[]},{"template_id":"free_create"},{"enabled":False}]:
        changed=dict(body,items=[dict(body["items"][0],**patch)])
        assert client.post(endpoint,json=changed).status_code in (409,422)
    assert not client.get(project(pid)+"/tasks").json()["data"]
    body["items"][0].update(prompt="只改指定色块",aspect_ratio="3:4")
    response=client.post(endpoint,json=body)
    assert response.is_success,response.text
    task=response.json()["data"]["tasks"][0]["task"]
    assert task["execution_mode"]=="mock" and task["template_id"]=="image_refine_inpaint"
    assert task["inputs"]["prompt"]=="只改指定色块" and task["inputs"]["aspect_ratio"]=="3:4"
    assert task["parent_asset_id"]==ref["asset_id"] and task["source_node_id"]==ref["node_id"]
    assert task["effective_inputs"]["base_image_asset_id"]==ref["asset_id"]
    for retry in (body,dict(body,client_request_id="other-id")):
        result=client.post(endpoint,json=retry).json()["data"]
        assert result["tasks"][0]["task"]["id"]==task["id"]
    deadline=time.monotonic()+5
    while time.monotonic()<deadline:
        tasks=client.get(project(pid)+"/tasks").json()["data"]
        if tasks[0]["status"]=="succeeded":
            break
        time.sleep(.02)
    assert len(tasks)==1 and len(tasks[0]["output_assets"])==1
    assert client.get(tasks[0]["output_assets"][0]["url"]).content.startswith(b"\x89PNG")
    saved=client.get(path(pid)+"/messages").json()["data"][-1]["plan_card"]
    assert saved["status"]=="executed" and saved["executed_task_ids"]==[task["id"]]
    assert saved["reference_assets"]=={ref["node_id"]:ref["asset_id"]}
    assert client.post(path(pid)+"/reset").is_success
    assert client.post(endpoint,json=body).status_code==404
    assert len(client.get(project(pid)+"/tasks").json()["data"])==1


def test_stale_second_group_rolls_back_all_and_preview_only(client, cloud, project_id):
    pid=project_id
    ref=picture(client,pid)
    cloud.answer=card(item("first"),item("second",[ref["node_id"]]))
    endpoint,body=get_plan(client,pid,references=[ref])
    client.put(BASE+"/settings",json={"mock_mode":False})
    assert client.post(endpoint,json=body).json()["error"]["code"]=="AGENT_PREVIEW_ONLY"
    client.put(BASE+"/settings",json={"mock_mode":True})
    picture(client,pid,revision=1)
    assert client.post(endpoint,json=body).json()["error"]["code"]=="INVALID_CANVAS_REFERENCE"
    assert not client.get(project(pid)+"/tasks").json()["data"]
    assert client.get(path(pid)+"/messages").json()["data"][-1]["plan_card"]["status"]=="draft"
    body["items"]=body["items"][:1]
    assert client.post(endpoint,json=body).is_success
    cloud.answer=card(item())
    second,_=get_plan(client,pid)
    assert client.post(second,json=body).json()["error"]["code"]=="REQUEST_ID_CONFLICT"


def test_count_across_groups_and_rejected_card_data(client,cloud,project_id):
    cloud.answer=card(item("a"),item("b"))
    _,body=get_plan(client,project_id,"生成一张3:4海报")
    assert len(body["items"])==1 and body["items"][0]["batch_size"]==1
    for answer in [card(item(refs=["node-other"])),card(dict(item(),batch_size=5)),card(item(),item()),
                   card(item())[:-4],card(item())+card(item()),card(dict(item(),prompt=""))]:
        cloud.answer=answer
        result=client.post(path(project_id)+"/chat",json={"message":"生成海报"})
        assert events(result)[-1][0]=="done"
        assert plans.FENCE not in result.text and "event: plan_card" not in result.text
    cloud.answer=card(item())
    result=client.post(path(project_id)+"/chat",json={"message":"不要联网或出图"})
    assert "event: plan_card" not in result.text
    assert not client.get(project(project_id)+"/tasks").json()["data"]


@pytest.mark.parametrize("query,count",[
    ("生成一张3:4海报",1),("帮我画 2 张海报",2),("给我两张",2),
    ("沿用第二个方向，做一张 3:4 的竖版海报底图，顶部留白，先给出图计划。",1),
    ("参考一张图",None),("每组生成三张",None),("第1张的标签",None),("生成1-3张",None),
    ("生成一张海报和一张封面",None),("生成12张",None),("按每张做一张",None),
])
def test_count_hints(query,count):
    assert plans.requested_quantity(query)==count



def test_plan_fallback_and_shared_negation(client, cloud, project_id):
    assert plans.normalize_query("不要出图或联网。") == "不要出图，也不要联网。"
    assert plans.normalize_query("不要联网，直接出图。") == "不要联网，直接出图。"
    assert plans.requested_quantity("把这张图改成一张竖版KV") == 1
    assert plans.requested_quantity("请给我1张参考图") is None
    cloud.answer = card(dict(item(), model_id="retired"))
    _, body = get_plan(client, project_id, "只要出图计划，不要实际出图。")
    assert body["items"][0]["model_id"] == "frame_preview"
    cloud.answer = card(dict(item(), route_type="template", model_id=None, template_id="graphic_asset_icon"))
    _, body = get_plan(client, project_id, "给一个16:10出图计划")
    assert body["items"][0]["model_id"] == "frame_preview"
    assert "已切换" in body["items"][0]["route_reason"]
    cloud.answer = card(item())
    assert "event: plan_card" not in client.post(path(project_id)+"/chat", json={"message":"不要出图计划"}).text
    assert plans.FENCE not in client.get(path(project_id)+"/messages").text


def test_mark_does_not_get_dropped_and_no_imagined_files(client, cloud, project_id):
    data = item(refs=["one"])
    data["reference_node_ids"] = []
    cloud.answer = card(data)
    result = events(client.post(path(project_id)+"/chat", json={"message": "给我改图计划"}))
    assert "底图" in result[-2][1]["text"]
    assert not any(event == "plan_card" for event,_ in result)
    ref = picture(client, project_id)
    ref["markers"] = [dict(index=1, x=0.2, y=0.9, label="窄一些")]
    _, body = get_plan(client, project_id, references=[ref])
    assert body["items"][0]["reference_node_ids"] == [ref["node_id"]]


def test_broken_thinking_tags_fail_closed(client, cloud, project_id):
    cloud.answer = "should-not-display</think>正文"
    response = client.post(path(project_id)+"/chat", json={"message": "看看"})
    assert events(response)[-1][1]["code"] == "DIFY_INCOMPLETE"
    assert "should-not-display" not in response.text
    assert client.get(path(project_id)+"/messages").json()["data"] == []


@pytest.mark.parametrize("code,template,ratio", [
    ("WF1", "concept_generate", "3:4"),
    ("WF2", "graphic_asset_icon", "1:1"),
])
def test_one_shot_workflow_trial_bound_to_project_and_exact_plan(
        client, app, cloud, project_id, monkeypatch, code, template, ratio):
    pid = project_id
    fake_id = "123456780123"
    monkeypatch.setitem(plans.WORKFLOW_IDS, code, fake_id)
    scheduled = []
    monkeypatch.setattr(app.state.manager, "schedule", lambda batch: scheduled.extend(batch))
    with app.state.db.write() as conn:
        conn.execute("UPDATE templates SET runninghub_id=? WHERE id=?", (fake_id, template))
    client.put(BASE + "/settings", json={"mock_mode": False, "api_key": "offline-test-only"})
    app.state.agent_workflow_trials = {pid: code}
    cloud.answer = card(dict(item(), route_type="template", template_id=template, model_id=None,
                             prompt="A stack of vintage books", batch_size=1, aspect_ratio=ratio))
    url, data = get_plan(client, pid)
    alt_url, alt = get_plan(client, pid)
    alt.update(client_request_id="other", confirm_workflow=code)
    assert client.post(url, json=data).status_code == 409
    data["confirm_workflow"] = code
    for bad in (dict(data, confirm_workflow="WF2" if code == "WF1" else "WF1"),
                dict(data, items=[dict(data["items"][0], batch_size=2)]),
                dict(data, items=[dict(data["items"][0], prompt="不同的内容")])):
        assert client.post(url, json=bad).status_code == 409
    app.state.agent_workflow_trials.clear()
    assert client.post(url, json=data).status_code == 409
    app.state.agent_workflow_trials[pid] = code
    assert not scheduled and client.get(project(pid)+"/tasks").json()["data"] == []
    for attempt in (data, dict(data, client_request_id="retried")):
        result = client.post(url, json=attempt)
        assert result.is_success, result.text
        task = result.json()["data"]["tasks"][0]["task"]
        assert task["execution_mode"] == "runninghub_workflow"
        assert task["workflow_code"] == code and task["id"] == scheduled[0]["id"]
    assert client.post(alt_url, json=alt).status_code == 409
    assert len(scheduled) == 1


def test_short_drawing_request_and_catalog_constraints(client, cloud, project_id):
    original = "帮我画个小面包图标吧，想要手绘感，可爱一点。"
    assert plans.prepare_query(original, []).startswith("请给出图计划")
    assert plans.prepare_query("春季体验课海报底图，左边留白，出一张就好。", []).startswith("请给出图计划")
    for question in ("怎么画个小面包图标？", "帮我画个小面包图标的提示词", "画个图标，先不出图。",
                     "给我画个图标的思路", "画个图标怎么收费", "我想做个图标",
                     "海报先不出图，只给我建议，出一张就好。"):
        assert plans.prepare_query(question, []) == question
    assert "请给出图计划" not in plans.prepare_query("发票，出一张就好。", [])
    cloud.answer = card(dict(item(), route_type="template", template_id="graphic_asset_icon",
                             model_id=None, prompt="手绘牛角包", batch_size=1, aspect_ratio="3:4"))
    _, body = get_plan(client, project_id, original)
    assert body["items"][0]["template_id"] == "graphic_asset_icon"
    assert body["items"][0]["aspect_ratio"] == "1:1"
    info = json.loads(cloud.requests[-1]["inputs"]["available_templates"])
    descriptions = {t["id"]:t["description"] for t in info}
    assert "英文" in descriptions["concept_generate"] and "1:1" in descriptions["graphic_asset_icon"]
    assert "后期拼合" in descriptions["concept_generate"]
    _, body = get_plan(client, project_id, "画个小面包图标，竖版 3:4")
    assert body["items"][0]["model_id"] == "frame_preview"
    assert not client.get(project(project_id)+"/tasks").json()["data"]


def test_selected_renders_use_their_own_confirmed_purpose_not_the_latest_message(client, cloud, project_id):
    from test_tasks import await_task
    pid = project_id
    book = dict(item("book"), title="换书海报", purpose="俯拍长桌，标题在上方后期排。", batch_size=1,
                prompt="Table of old books. " + "Natural light. " * 28 + "Keep top third clear.")
    cup = dict(item("cup"), title="陶艺课", purpose="青釉杯在右下角。", prompt="Turquoise cup.", batch_size=1)
    cloud.answer = card(book, cup)
    url, body = get_plan(client, pid)
    tasks = client.post(url, json=body).json()["data"]["tasks"]
    nodes = []
    for i, row in enumerate(tasks):
        task = await_task(client, row["task"]["id"])
        nodes.append(dict(id=f"image-{i}", asset_id=task["output_assets"][0]["id"], title="未命名"))
    saved = client.put(project(pid)+"/canvas", json=dict(expected_revision=0, nodes=nodes, edges=[], viewport={}))
    assert saved.is_success
    cloud.answer = "这是复核结果"
    response = client.post(path(pid)+"/chat", json={"referenced_node_ids":["image-1","image-0"], "message":"能用吗？"})
    assert events(response)[-1][0] == "done"
    req = cloud.requests[-1]
    assert "逐图核对" in req["query"]
    first, second = json.loads(req["inputs"]["selected_canvas_nodes"])
    assert cup["purpose"] in first["prompt"] and book["purpose"] not in first["prompt"]
    assert book["purpose"] in second["prompt"] and cup["purpose"] not in second["prompt"]
    assert len(second["prompt"]) <= 300 and second["prompt"].endswith("Keep top third clear.")
    assert client.post(path(pid)+"/reset").is_success
    response = client.post(path(pid)+"/chat", json={"referenced_node_ids":["image-1"], "message":"能用吗？"})
    assert events(response)[-1][0] == "done"
    assert json.loads(cloud.requests[-1]["inputs"]["selected_canvas_nodes"])[0]["prompt"] == cup["prompt"]


@pytest.mark.parametrize("problem", ["用书脊拼出换字", "Old books forming one large Chinese character.",
                                    "Book spines laid flat to form the shape of a single Chinese character."])
def test_wf1_corrects_only_the_text_plan_and_reuses_confirmation_on_replay(client, cloud, project_id, problem):
    initial = dict(item(), route_type="template", template_id="concept_generate", model_id=None, prompt=problem,
                   purpose="上方留白，设计师后期拼字。", aspect_ratio="3:4", batch_size=1)
    corrected = dict(initial, prompt="Distinct vintage books on a tabletop. Empty ivory upper third.")
    cloud.answer = [card(initial), card(corrected)]
    payload = {"message":"生成一张3:4的换书海报底图", "client_request_id":"controlled-poster"}
    response = events(client.post(path(project_id)+"/chat", json=payload))
    assert any(k == 'status' and v["phase"] == "revise" for k,v in response)
    assert response[-2][1]["plan"]["items"] == [corrected]
    assert cloud.requests[1]["conversation_id"] == "demo" and cloud.requests[1]["files"] == []
    assert len(client.get(path(project_id)+"/messages").json()["data"]) == 2
    assert events(client.post(path(project_id)+"/chat", json=payload))[-2] == response[-2]
    assert len(cloud.requests) == 2
    assert not client.get(project(project_id)+"/tasks").json()["data"]


@pytest.mark.parametrize("change", [{}, {"prompt":"A stack of old books", "aspect_ratio":"1:1"},
                                      {"prompt":"A stack of old books", "batch_size":2}])
def test_wf1_correction_cannot_loop_or_change_order(client, cloud, project_id, change):
    initial = dict(item(), route_type="template", template_id="concept_generate", model_id=None, prompt="旧书",
                   aspect_ratio="3:4", batch_size=1)
    cloud.answer = [card(initial), card(dict(initial, **change))]
    result = events(client.post(path(project_id)+"/chat", json={"message":"生成换书海报底图"}))
    assert result[-1][0] == "done" and "尚未提交" in result[-2][1]["text"]
    assert len(cloud.requests) == 2 and not any(k == "plan_card" for k, _ in result)
    assert not client.get(project(project_id)+"/tasks").json()["data"]


def test_wf1_mixed_card_repairs_all_conflicts_but_preserves_other_work(client, cloud, project_id):
    first = dict(item("poster"), route_type="template", template_id="concept_generate", model_id=None,
                 prompt="长桌旧书", purpose="拼字海报", aspect_ratio="3:4", batch_size=1)
    second = dict(first, id="cover", prompt="Books forming a Chinese character.")
    icon = dict(first, id="icon", template_id="graphic_asset_icon", aspect_ratio="1:1", prompt="面包图标")
    ready = dict(first, id="cup", prompt="Green ceramic cup in lower right corner.")
    fixed = dict(first, prompt="Old books on a long table.", purpose="书脊后期拼字")
    fixed_cover = dict(second, prompt="Flat lay of separate books on ivory paper.")
    cloud.answer = [card(first, icon, second, ready),
                    card(dict(fixed, title="多余改名"), dict(icon, prompt="苹果"),
                         fixed_cover, dict(ready, prompt="New item."))]
    result = events(client.post(path(project_id)+"/chat", json={"message":"生成一套活动物料"}))
    assert len(cloud.requests) == 2
    request = cloud.requests[1]["query"]
    assert "poster" in request and "cover" in request and "icon" not in request and "cup" not in request
    assert result[-2][1]["plan"]["items"] == [fixed, icon, fixed_cover, ready]
    assert not client.get(project(project_id)+"/tasks").json()["data"]


def test_wf1_unsupported_wide_ratio_uses_disclosed_preview_only(client, cloud, project_id):
    cloud.answer = card(dict(item(), route_type="template", template_id="concept_generate", model_id=None,
                             prompt="A reading table.", aspect_ratio="16:9", batch_size=1))
    response = events(client.post(path(project_id)+"/chat", json={"message":"生成16:9横版底图"}))
    planned = response[-2][1]["plan"]["items"][0]
    assert planned["model_id"] == "frame_preview" and "已切换" in planned["route_reason"]
    assert planned["aspect_ratio"] == "16:9" and planned["template_id"] is None
    assert not client.get(project(project_id)+"/tasks").json()["data"]
