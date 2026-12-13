import asyncio
from io import BytesIO
import json
from threading import Event, get_ident

from PIL import Image
import pytest

from app.routers import cli_providers
from app.services import cli_runner, mock_runner
from test_cli_providers import configuration, fake_cli, png
from test_tasks import API, await_task


@pytest.mark.parametrize(("tier", "ratio", "n_refs", "expected"), [
    ("1K", "3:4", 0, (768, 1024)),
    ("2K", "4:3", 1, (2048, 1536)),
    ("4K", "21:9", 2, (4096, 1755)),
])
def test_free_mock_files_match_requested_size(tmp_path, monkeypatch, tier, ratio, n_refs, expected):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    refs = []
    for i in range(n_refs):
        path = tmp_path / f"ref-{i}.png"
        Image.new("RGB", (30, 20), ("red", "blue")[i]).save(path)
        refs.append(path)
    target = tmp_path / "test.part"
    asyncio.run(mock_runner.render([target], {"aspect_ratio": ratio, "resolution": tier},
                                   "free_create", None, lambda _: None, references=refs))
    with Image.open(target) as result:
        assert result.format == "PNG" and result.size == expected
        if refs:
            assert result.getpixel((0, 0)) == (255, 0, 0)
        if len(refs) == 2:
            assert result.getpixel((result.width - 1, 0)) == (0, 0, 255)


@pytest.mark.parametrize(("template", "inputs"), [
    ("free_create", {}),  # Already-queued tasks without a resolution.
    ("white_model_render", {"resolution": "2k"}),
    ("white_model_render", {"resolution": "2K"}),
])
def test_legacy_mock_render_size(tmp_path, monkeypatch, template, inputs):
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)
    output = tmp_path / "legacy.part"
    asyncio.run(mock_runner.render([output], {**inputs, "aspect_ratio": "4:3"}, template, None, lambda _: None))
    with Image.open(output) as image:
        assert image.size == (768, 576)


@pytest.mark.parametrize("provider", ["codex", "antigravity"])
def test_local_cli_requests_resolution_and_keeps_native_asset(provider, client, project_id, tmp_path, monkeypatch):
    exe = fake_cli(tmp_path, provider)
    fixture_probe = cli_providers.probe

    async def probe(key, custom=""):
        if key == provider and custom == str(exe):
            return await cli_runner.probe(key, custom)
        return await fixture_probe(key, custom)

    monkeypatch.setattr(cli_providers, "probe", probe)
    record = client.post(f"{API}/cli-providers/{provider}/detect", json={"custom_binary_path": str(exe)})
    assert record.is_success, record.text
    client.put(f"{API}/settings", json={"mock_mode": False})
    response = client.post(f"{API}/tasks", json={
        "template_id": "free_create", "client_request_id": "cli-resolution", "project_id": project_id,
        "model_id": "cli_" + provider, "inputs": {"prompt": "沙丘", "aspect_ratio": "3:4", "resolution": "4K"},
    })
    assert response.is_success, response.text
    task = await_task(client, response.json()["data"]["id"])
    assert task["status"] == "succeeded", task
    data = json.loads((tmp_path / "captured").read_text())[1]
    prompt = data if provider == "codex" else json.loads(data)["message"]["content"]
    brief = json.loads(prompt.splitlines()[-1])
    assert (brief["resolution"], brief["target_width_px"], brief["target_height_px"]) == ("4K", 3072, 4096)
    assert "3072x4096" in prompt and task["effective_inputs"]["resolution"] == "4K"
    asset = task["output_assets"][0]
    returned = client.get(asset["url"]).content
    with Image.open(BytesIO(returned)) as image:
        assert image.size == (asset["width"], asset["height"]) == (13, 9)
    assert returned == png()


def test_legacy_lowercase_resolution_not_sent_to_local_cli(tmp_path):
    executable = fake_cli(tmp_path, "codex")
    asyncio.run(cli_runner.generate_cli(configuration("codex", executable), {"prompt": "test", "resolution": "2k"},
                                        [], [tmp_path / "generated.part"]))
    prompt = json.loads((tmp_path / "captured").read_text())[1]
    assert json.loads(prompt.splitlines()[-1]) == {"prompt": "test"}


def test_mock_cancellation_finishes_only_the_started_write(tmp_path, monkeypatch):
    started, finish = Event(), Event()
    test_thread = get_ident()
    monkeypatch.setattr(mock_runner, "STEP_SECONDS", 0)

    def slow_write(target, *_):
        assert get_ident() != test_thread
        started.set()
        assert finish.wait(3)
        target.write_bytes(b"finished")

    monkeypatch.setattr(mock_runner, "_render_preview", slow_write)
    targets = [tmp_path / f"stage-{n}.part" for n in (0, 1)]

    async def cancel():
        task = asyncio.create_task(mock_runner.render(targets, {}, "free_create", None, lambda _: None))
        assert await asyncio.to_thread(started.wait, 1)
        task.cancel()
        await asyncio.sleep(0)
        assert not task.done()
        finish.set()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(cancel())
    assert targets[0].read_bytes() == b"finished" and not targets[1].exists()
