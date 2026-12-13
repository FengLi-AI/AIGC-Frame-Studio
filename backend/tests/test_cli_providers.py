import asyncio
import base64
import json
from io import BytesIO
import os
from pathlib import Path
import sys
from uuid import uuid4

from PIL import Image
import pytest

from app.cli_providers import cli_record, list_cli_models, require_cli_endpoint
from app.common import ApiError
from app.routers import cli_providers as router
from app.services import cli_runner as runner


def png():
    out = BytesIO()
    Image.new("RGB", (13, 9), "teal").save(out, "PNG")
    return out.getvalue()


def executable(tmp_path, name, body):
    binary = tmp_path / name
    binary.write_text(f"#!{sys.executable}\n" + body)
    binary.chmod(0o700)
    return binary


def fake_cli(tmp_path, provider, generate=None, logged_in=True):
    name = "codex" if provider == "codex" else "agy"
    quota = json.dumps({"status": "SUCCESS", "num_turns": 0, "command": {"name": "usage", "data": {"groups": ["test"]}}})
    status = ("Logged in using ChatGPT" if name == "codex" else quota) if logged_in else "not logged in"
    image = base64.b64encode(png()).decode()
    return executable(tmp_path, name, f"""
import base64, json, os, pathlib, sys
a = sys.argv[1:]
if a in (['login','status'], ['usage','--json']):
    print({status!r})
    sys.exit({0 if logged_in else 1})
text = sys.stdin.read()
pathlib.Path({str(tmp_path / 'captured')!r}).write_text(json.dumps([a, text, os.getcwd(), os.environ.get('MY_APP_SECRET')]))
encoded = {image!r}
""" + (generate if generate is not None else "pathlib.Path('generated-1.png').write_bytes(base64.b64decode(encoded))\n"))


def configuration(key, path):
    return {"id": f"cli_{key}", "provider_id": key, "resolved_path": str(path.resolve())}


@pytest.mark.parametrize("role", ["member", "director", "admin"])
def test_four_slot_probe_cache_and_role_can_toggle_channel(client, app, tmp_path, monkeypatch, role):
    codex = fake_cli(tmp_path, "codex")
    monkeypatch.setattr(router, "probe", runner.probe)
    monkeypatch.setattr(runner, "BUNDLED", {})
    monkeypatch.setattr(runner.shutil, "which", lambda name: str(codex) if name == "codex" else None)
    monkeypatch.setenv("HOME", str(tmp_path))
    headers = {"X-Actor-Role": role}
    models = client.get("/api/v1/models", headers=headers).json()["data"]
    assert [m["id"] for m in models if m["provider_type"] == "local_cli"] == ["cli_codex"]
    statuses = client.get("/api/v1/cli-providers", headers=headers).json()["data"]
    assert [v["id"] for v in statuses] == ["codex", "antigravity", "dreamina", "kling"]
    assert statuses[0]["logged_in"] and statuses[0]["enabled"] and statuses[0]["max_reference_images"] == 5
    assert statuses[2]["implementation_status"] == "adapter_ready" and not statuses[2]["enabled"]
    channel = "/api/v1/cli-providers/codex"
    detected = client.post(channel + "/detect", headers=headers, json={"custom_binary_path": str(codex)})
    assert detected.status_code == 200, detected.text
    assert detected.json()["data"]["detected"] and detected.json()["data"]["logged_in"]
    disabled = client.put(channel, headers=headers, json={"enabled": False})
    assert disabled.status_code == 200, disabled.text
    updated = disabled.json()["data"]
    assert not updated["enabled"] and updated["custom_binary_path"] == str(codex)
    assert not client.post(channel + "/detect", headers=headers).json()["data"]["enabled"]
    with app.state.db.read() as conn:
        assert cli_record(conn, "codex")["enabled"] == 0 and not list_cli_models(conn)
    assert "cli_codex" not in [m["id"] for m in client.get("/api/v1/models", headers=headers).json()["data"]]
    enabled = client.put(channel, headers=headers, json={"enabled": True})
    assert enabled.status_code == 200, enabled.text
    assert enabled.json()["data"]["enabled"]
    assert "cli_codex" in [m["id"] for m in client.get("/api/v1/models", headers=headers).json()["data"]]


def test_custom_binary_validation_and_login_diagnostics(client, tmp_path, app, monkeypatch):
    monkeypatch.setattr(router, "probe", runner.probe)
    for invalid in ("codex", "/no/such/codex", str(tmp_path), str(sys.executable)):
        resp = client.post("/api/v1/cli-providers/codex/detect", json={"custom_binary_path": invalid})
        assert resp.status_code == 400 and resp.json()["error"]["code"] == "CLI_NOT_FOUND"
    logged_out = fake_cli(tmp_path, "codex", logged_in=False)
    record = client.post("/api/v1/cli-providers/codex/detect", json={"custom_binary_path": str(logged_out)}).json()["data"]
    assert record["detected"] and not record["logged_in"]
    with app.state.db.read() as conn, pytest.raises(ApiError) as exc:
        require_cli_endpoint(conn, "cli_codex")
    assert exc.value.code == "CLI_NOT_LOGGED_IN"


@pytest.mark.parametrize("provider", ["codex", "antigravity"])
def test_real_subprocess_uses_isolated_images_and_data_only_input(provider, tmp_path, monkeypatch):
    exe = fake_cli(tmp_path, provider)
    source = tmp_path / "my ref.png"
    source.write_bytes(png())
    output = tmp_path / "task.0.part"
    brief = "请画描述中的字面符号 $(...) 和 ;"
    monkeypatch.setenv("MY_APP_SECRET", "never forward")
    asyncio.run(runner.generate_cli(configuration(provider, exe), {"prompt": brief, "aspect_ratio": "3:4"}, [source], [output]))
    argv, data, cwd, secret = json.loads((tmp_path / "captured").read_text())
    assert output.read_bytes() == png() and source.read_bytes() == png()
    assert not Path(cwd).exists() and secret is None
    assert brief in data and all(brief not in arg and str(source) not in arg for arg in argv)
    assert str(tmp_path) != cwd and "refs/reference-1.png" in data
    if provider == "codex":
        assert "--ephemeral" in argv and "--ignore-user-config" in argv and "--ignore-rules" in argv
        assert argv[argv.index("--sandbox")+1] == "read-only" and argv[-1] == "-"
        assert "shell_tool" in argv and "hooks" in argv and "plugins" in argv
    else:
        assert "--sandbox" in argv and "--disable-slash-commands" in argv and "--dangerously-skip-permissions" not in argv
        permissions = json.loads(argv[argv.index("--settings")+1])["permissions"]
        assert {"command(*)", "mcp(*)", "execute_url(*)", "write_file(*)"}.issubset(permissions["deny"])
        assert json.loads(data)["event"] == "user"


def test_native_parent_then_only_its_image_subagent_outputs(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    parent, child, outsider = [str(uuid4()) for _ in range(3)]
    brain = tmp_path / ".gemini/antigravity-cli/brain"
    for sid in (parent, child, outsider):
        (brain / sid).mkdir(parents=True)
    (brain / child / "design.jpg").write_bytes(png())
    (brain / outsider / "another.png").write_bytes(png())
    stream = b"\n".join(json.dumps(event).encode() for event in [
        {"event": "step_update", "step_update": {"conversation_id": parent, "subagent_info": {"subagents": [
            {"type_name": "image-generator", "conversation_id": child}, {"type_name": "other", "conversation_id": outsider}]}}},
        {"event": "result", "result": {"conversation_id": parent, "status": "SUCCESS", "response": str(brain / outsider / "another.png")}},
    ])
    assert runner._session_artifacts("antigravity", stream, 0) == [brain / child / "design.jpg"]
    (brain / parent / "result.png").write_bytes(png())
    assert runner._session_artifacts("antigravity", stream, 0) == [brain / parent / "result.png"]
    # A forged path in the user-visible result message cannot name a filesystem root.
    assert not runner._session_artifacts("codex", b'{"type":"thread.started","thread_id":"../secret"}', 0)


@pytest.mark.parametrize("kind", ["symlink", "hardlink", "invalid", "missing", "text_path"])
def test_never_publish_unverified_or_outside_artifacts(tmp_path, kind):
    outside = tmp_path / "other.png"
    outside.write_bytes(png())
    statements = {
        "symlink": f"pathlib.Path('generated-1.png').symlink_to({str(outside)!r})",
        "hardlink": f"os.link({str(outside)!r},'generated-1.png')",
        "invalid": "pathlib.Path('generated-1.png').write_text('wrong')", "missing": "pass",
        "text_path": f"print({str(outside)!r})",
    }
    exe = fake_cli(tmp_path, "codex", generate=statements[kind])
    out = tmp_path / "result.part"
    with pytest.raises(ApiError) as exc:
        asyncio.run(runner.generate_cli(configuration("codex", exe), {"prompt": "x"}, [], [out]))
    assert exc.value.code == "CLI_EXECUTION_FAILED" and not out.exists() and outside.read_bytes() == png()


def test_reference_limit_mask_and_timeout_fail_cleanly(tmp_path, monkeypatch):
    exe = fake_cli(tmp_path, "codex", generate="import time; time.sleep(10)")
    ep = configuration("codex", exe)
    out = tmp_path / "task.part"
    for inputs, refs in (({}, [out] * 6), ({"mode": "inpaint"}, [])):
        with pytest.raises(ApiError) as exc:
            asyncio.run(runner.generate_cli(ep, inputs, refs, [out]))
        assert exc.value.status_code == 422
    monkeypatch.setattr(runner, "GENERATION_TIMEOUT", 0.15)
    with pytest.raises(ApiError, match="超时") as exc:
        asyncio.run(runner.generate_cli(ep, {"prompt": "x"}, [], [out]))
    assert exc.value.code == "CLI_EXECUTION_FAILED" and not out.exists()


def test_auth_probe_timeout_is_not_reported_as_logout(tmp_path, monkeypatch):
    exe = executable(tmp_path, "codex", "import time\ntime.sleep(10)")
    monkeypatch.setattr(runner, "PROBE_TIMEOUT", 0.1)
    with pytest.raises(ApiError) as exc:
        asyncio.run(runner.generate_cli(configuration("codex", exe), {}, [], [tmp_path / "task.part"]))
    assert exc.value.code == "CLI_EXECUTION_FAILED" and "超时" in exc.value.message


def test_static_model_catalog_does_not_establish_antigravity_login(tmp_path):
    exe = executable(tmp_path, "agy", "print('gemini-4-test\tGemini demo')\n")
    result = asyncio.run(runner.probe("antigravity", str(exe)))
    assert result["detected"] and not result["logged_in"]


def test_unbounded_cli_diagnostics_are_stopped(tmp_path, monkeypatch):
    fake = executable(tmp_path, "codex", "import sys\nwhile True: sys.stdout.buffer.write(b'a' * 65536)\n")
    monkeypatch.setattr(runner, "MAX_OUTPUT_LOG", 2048)
    with pytest.raises(ApiError, match="超过大小限制"):
        asyncio.run(asyncio.wait_for(runner._invoke([str(fake)], tmp_path, 3), timeout=5))


def test_tiff_reference_first_frame_is_staged_as_alpha_png(tmp_path):
    src = tmp_path / "展板素材.tiff"
    first = Image.new("RGBA", (3, 2), (10, 40, 50, 70))
    second = Image.new("RGBA", (3, 2), (100, 5, 4, 255))
    first.save(src, save_all=True, append_images=[second])
    original = src.read_bytes()
    staged = runner._stage_reference(src, tmp_path, 1)
    with Image.open(staged) as decoded:
        assert decoded.format == "PNG" and decoded.getpixel((1, 1)) == (10, 40, 50, 70)
        assert decoded.n_frames == 1
    assert src.read_bytes() == original
