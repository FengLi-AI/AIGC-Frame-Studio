import pytest
from fastapi.testclient import TestClient

from app.main import create_app


@pytest.fixture(autouse=True)
def offline_cli_discovery(monkeypatch):
    monkeypatch.setenv('AIGC_SEED_EXAMPLES', '0')
    # Developing on a machine with active subscriptions must not change the
    # test database's default model catalog or invoke the developer's CLIs.
    async def absent(provider_id, custom_path):
        return {"detected": False, "resolved_path": None, "logged_in": False, "status_message": "未检测到本机 CLI。"}

    monkeypatch.setattr("app.routers.cli_providers.probe", absent)


@pytest.fixture
def app(tmp_path):
    return create_app(tmp_path / "storage")


@pytest.fixture
def client(app):
    with TestClient(app) as session:
        yield session


@pytest.fixture
def project_id(client):
    return client.post("/api/v1/projects", json={"name": "展厅测试"}).json()["data"]["id"]
