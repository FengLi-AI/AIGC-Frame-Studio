"""Browser fixture using the unmodified FastAPI app and a private, disposable store.

The UI, HTTP routes, task queue, canvas database, PNGs and vault are real. Only
outbound provider traffic and CLI processes are replaced in this test process.
"""
import asyncio
import base64
import io
import json
import os
from contextlib import asynccontextmanager
from pathlib import Path
import socket
import sys
from uuid import uuid4

import httpx
import uvicorn
from PIL import Image, ImageDraw

ROOT = Path(__file__).resolve().parents[1]
TEMP = Path(os.environ["ASTRA_FIXTURE_DIR"]).resolve()
if TEMP.parent != (ROOT / "node_modules").resolve() or not TEMP.name.startswith(".astra-test-"):
    raise RuntimeError("Expected a private frontend test directory")
STORE = TEMP / "storage"
STORE.mkdir()
for key in list(os.environ):
    if key.startswith("AIGC_"):
        del os.environ[key]
os.environ["AIGC_STORAGE_DIR"] = str(STORE)
os.environ["AIGC_SEED_EXAMPLES"] = "0"
for code in ("WF1", "WF1B", "WF2", "WF3A", "WF3B", "WF4A", "WF4B"):
    os.environ["AIGC_WORKFLOW_ID_" + code] = "fixture-" + code
sys.path.insert(0, str(ROOT.parent / "backend"))

from app.main import app
from app.routers import cli_providers
from app.services import task_manager

# The live launcher swaps frontend/dist while these tests are running.
# Serve this test's own build so changes in the working tree are exercised.
from starlette.routing import Mount
from fastapi.staticfiles import StaticFiles
from app.services.cli_choices import stage_choices
from app.services.cli_runner import _store

app.router.routes[:] = [r for r in app.router.routes if not (isinstance(r, Mount) and r.name == "frontend")]
app.mount("/", StaticFiles(directory=TEMP / "ui", html=True), name="frontend")

def record(path):
    with (TEMP / "external.txt").open("a", encoding="utf-8") as log:
        print(path, file=log)

def output():
    image = Image.new("RGBA", (320, 200), "#eaddc5")
    draw = ImageDraw.Draw(image)
    draw.rectangle((35, 45, 190, 123), fill="#ec491d")
    draw.ellipse((150, 25, 270, 145), fill="#27231e")
    draw.text((35, 160), "LOCAL FIXTURE", fill="#101010")
    buffer = io.BytesIO()
    image.save(buffer, "PNG")
    return buffer.getvalue()

PNG = output()
B64 = base64.b64encode(PNG).decode("ascii")

async def fake_chatflow(request):
    assert request.headers["authorization"] == "Bearer app-fixture-offline"
    path = request.url.path
    if path == "/v1/info":
        return httpx.Response(200, json={"mode": "advanced-chat", "name": "Frame Offline"})
    if path == "/v1/parameters":
        fields = ("selected_canvas_nodes", "available_templates", "available_models")
        return httpx.Response(200, json={"file_upload": {"enabled": True},
                              "user_input_form": [{"paragraph": {"variable": k}} for k in fields]})
    if path == "/v1/files/upload":
        assert b'filename=' in request.content
        return httpx.Response(201, json={"id": uuid4().hex})
    assert path == "/v1/chat-messages"
    body = json.loads(request.content)
    refs = json.loads(body["inputs"]["selected_canvas_nodes"])
    if "出图计划" in body["query"]:
        assert body["conversation_id"] == "demo"
        item = dict(id="item", title="缩小标记", purpose="沿用版式", route_type="template",
                    template_id="image_refine_inpaint", route_reason="参考原图", prompt="降低角标饱和度",
                    aspect_ratio="16:10", batch_size=2, reference_node_ids=[refs[0]["node_id"]])
        plan = dict(plan_title="保留标题", plan_id="suggestion", status="draft", summary="", items=[item])
        answer = chr(96)*3 + "plan_card\n" + json.dumps(plan,ensure_ascii=False) + "\n" + chr(96)*3
    else:
        assert len(body["files"]) == 2
        assert "不要联网，也不要出图" in body["query"]
        assert refs[0]["markers"][0]["label"] == "更柔和"
        assert not body["conversation_id"]
        answer = "<think>internal-marker</think>**保留标题**\n弱化右下角标。\n\n参考来源：[样例](https://example.org/test)"
    events = [dict(event="node_started",data={"title":"识别需求与约束"}),
              dict(event="message", conversation_id="demo", answer=answer),
              dict(event="message_end",conversation_id="demo")]
    return httpx.Response(200, text="".join("data: "+json.dumps(e)+"\n\n" for e in events),
                          headers={"content-type":"text/event-stream"})

async def outbound(request):
    path = request.url.path
    record(path)
    if request.url.host == "api.dify.ai":
        return await fake_chatflow(request)
    if path == "/uc/openapi/accountStatus":
        data = {"remainPoint": 0}
    elif path == "/task/openapi/upload":
        assert b'filename=' in request.content
        data = {"fileName": "fixture/" + uuid4().hex + ".png"}
    elif path in ("/task/openapi/create", "/task/openapi/ai-app/run"):
        fields = json.loads(request.content)
        assert fields["nodeInfoList"]
        record("workflow:" + (fields.get("workflowId") or fields.get("webappId")))
        data = {"taskId": uuid4().hex}
    elif path == "/task/openapi/outputs":
        data = [{"fileType": "png", "fileUrl": "https://fixture.invalid/out.png"}]
    elif path == "/out.png":
        return httpx.Response(200, content=PNG)
    elif path == "/v1/models":
        return httpx.Response(200, json={"data":[{"id":"fixture-image"}]})
    elif path.endswith("/models/fixture-image"):
        return httpx.Response(200, json={"name":"fixture-image"})
    elif path.endswith(":generateContent"):
        part = {"inlineData":{"mimeType":"image/png","data":B64}}
        return httpx.Response(200,json={"candidates":[{"content":{"parts":[part]}}]})
    elif path in ("/v1/images/edits", "/v1/images/generations"):
        if b'name="mask"' in request.content:
            assert b'name="image"' in request.content
            record("image+mask")
            await asyncio.sleep(1.3)
        return httpx.Response(200, json={"data":[{"b64_json":B64}]})
    elif path == "/v1/chat/completions":
        body = json.loads(request.content)
        if "modalities" in body:
            text = "data:image/png;base64," + B64
        elif "sub_category" in str(body["messages"][0]):
            text = json.dumps({"direction":"spatial","sub_category":"展厅空间","tags":["灯光","陈列","动线"]})
        else:
            text = "A softly lit courtyard with a suspended orange installation."
        return httpx.Response(200,json={"choices":[{"message":{"content":text}}]})
    else:
        raise AssertionError("Unexpected outbound path " + path)
    return httpx.Response(200,json={"code":0,"data":data})

class OfflineClient(httpx.AsyncClient):
    def __init__(self, *args, **kwargs):
        kwargs["transport"] = httpx.MockTransport(outbound)
        super().__init__(*args, **kwargs)

async def probe(key, custom):
    ready = key in ("codex", "antigravity")
    return dict(detected=ready, resolved_path="fixture-" + key if ready else None,
                logged_in=ready, status_message="浏览器测试渠道")

async def render_cli(endpoint, inputs, paths, targets):
    assert endpoint["resolved_path"].startswith("fixture-")
    assert all(p.is_file() for p in paths)
    record("cli:" + endpoint["id"])
    await asyncio.sleep(2.4 if '等待验收' in inputs.get('prompt', '') else 0.12)
    if "展台方案双候选" in inputs.get("prompt",""):
        options = [TEMP / "first.png", TEMP / "second.png"]
        options[0].write_bytes(PNG)
        Image.new("RGB", (321, 201), "#3d6849").save(options[1])
        stage_choices(targets[0], options, _store)
    for path in targets:
        path.write_bytes(PNG)

httpx.AsyncClient = OfflineClient
cli_providers.probe = probe
task_manager.generate_cli = render_cli
task_manager.POLL_SECONDS = 0.08

original = app.router.lifespan_context

@asynccontextmanager
async def lifespan(application):
    async with original(application):
        # Phase 2 serves existing vectors but has no public vector conversion route.
        vector = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 48 48"><circle cx="24" cy="24" r="20" fill="coral"/></svg>'
        (STORE / "outputs" / "existing.svg").write_text(vector, encoding="utf-8")
        with application.state.db.write() as db:
            db.execute("""INSERT INTO assets (id,project_id,kind,file_path,width,height,mime_type,created_at)
                VALUES ('fixture-svg','creation_stream','output','outputs/existing.svg',48,48,'image/svg+xml','2026-01-01T00:00:00Z')""")
        yield

app.router.lifespan_context = lifespan

if __name__ == "__main__":
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
        print(port, flush=True)
        uvicorn.Server(uvicorn.Config(app, log_level="error")).run(sockets=[listener])
