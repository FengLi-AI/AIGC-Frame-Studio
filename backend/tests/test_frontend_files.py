"""The switcher can change the next page without invalidating an open editor."""

from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.frontend_files import FrontendFiles


def test_switch_keeps_deferred_modules_but_only_one_active_page(tmp_path):
    dist = tmp_path / "dist"
    builds = tmp_path / "ui-builds"
    dist.mkdir()
    (dist / "index.html").write_text("first")
    app = FastAPI()
    app.mount("/", FrontendFiles(dist, builds))
    with TestClient(app) as client:
        assert client.get("/").text == "first"
        assert client.get("/assets/Canvas-Hy_75uLs.js").status_code == 404
        # The builds may be added after startup.
        for name in ("polish", "redesign", "v21", "v30"):
            folder = builds / name
            (folder / "assets").mkdir(parents=True)
            (folder / "index.html").write_text(name)
            (folder / "assets" / f"{name}-qdkJ_4t7.css").write_text(name)
        (builds / "redesign" / "assets" / "Canvas-Hy_75uLs.js").write_text("lazy")
        (builds / "v21" / "studio").mkdir()
        (builds / "v21" / "studio" / "poster.jpg").write_bytes(b"preview")
        (builds / "v21" / "other.txt").write_text("not public")
        (builds / "v21" / "assets" / "unrelated.js").write_text("not public")
        (dist / "index.html").write_text("second")
        assert client.get("/").text == "second"
        assert client.get("/index.html?ui=polish").text == "second"
        for name in ("polish", "redesign", "v21", "v30"):
            assert client.get(f"/assets/{name}-qdkJ_4t7.css").text == name
        assert client.get("/assets/Canvas-Hy_75uLs.js").text == "lazy"
        assert client.get("/studio/poster.jpg").content == b"preview"
        for url in ("/v21/index.html", "/v30/index.html", "/other.txt", "/assets/unrelated.js", "/ui-builds/"):
            assert client.get(url).status_code == 404
        # In case of an identical public filename the active app wins.
        (dist / "studio").mkdir()
        (dist / "studio" / "poster.jpg").write_bytes(b"active")
        assert client.get("/studio/poster.jpg").content == b"active"
