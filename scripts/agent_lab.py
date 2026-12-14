"""Isolated loopback workspace. The only shared setting is the local Dify connection."""
import os
import sys
from pathlib import Path

from starlette.middleware.trustedhost import TrustedHostMiddleware

ROOT = Path(__file__).resolve().parents[1]
LAB = ROOT / "storage" / "agent-lab"
sys.path.insert(0, str(ROOT / "backend"))

for key in list(os.environ):
    if key.startswith("AIGC_") and key != "AIGC_DIFY_BASE_URL":
        del os.environ[key]
os.environ["AIGC_SEED_EXAMPLES"] = "0"

from app.agent.config import AgentConfig
from app.common import ApiError
from app.config import SettingsStore
from app.main import create_app


class PreviewOnly(SettingsStore):
    def get(self):
        return {**super().get(), "mock_mode": True, "api_key": "", "vault_server_url": ""}

    def update(self, change):
        if change.mock_mode is False or change.api_key or change.vault_server_url:
            raise ApiError(409, "LAB_PREVIEW_ONLY", "设计助手联调版仅支持本机模拟预览。")
        return super().update(change)


app = create_app(LAB / "workspace", frontend_dir=LAB / "ui")
app.state.settings = PreviewOnly(app.state.storage / "config.json")
app.state.agent_config = AgentConfig(ROOT / "storage" / "agent.json")
app.add_middleware(TrustedHostMiddleware, allowed_hosts=["127.0.0.1", "localhost"])
