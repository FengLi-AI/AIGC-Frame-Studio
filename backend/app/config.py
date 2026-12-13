import json
import os
import tempfile
from pathlib import Path
from threading import Lock

from app.models import SettingsUpdate


DEFAULTS = {"base_url": "https://www.runninghub.cn", "api_key": "", "mock_mode": True, "vault_server_url": ""}


def public_settings(settings: dict) -> dict:
    key = settings["api_key"]
    masked = ("****" + key[-4:]) if len(key) > 4 else ("****" if key else "")
    return {**settings, "api_key": masked}


class SettingsStore:
    def __init__(self, path: Path):
        self.path = path
        self.lock = Lock()

    def get(self) -> dict:
        try:
            return {**DEFAULTS, **json.loads(self.path.read_text(encoding="utf-8"))}
        except FileNotFoundError:
            return DEFAULTS.copy()

    def update(self, change: SettingsUpdate) -> dict:
        with self.lock:
            current = self.get()
            updates = change.model_dump(exclude_none=True)
            if "api_key" in updates:
                if updates["api_key"] == public_settings(current)["api_key"]:
                    updates.pop("api_key")
                else:
                    updates["api_key"] = updates["api_key"].strip()
            merged = {**current, **updates}
            # A reader sees either the previous or the new complete configuration.
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=self.path.parent,
                                             prefix=".config-", delete=False) as stream:
                tmp = Path(stream.name)
                try:
                    json.dump(merged, stream, ensure_ascii=False, indent=2)
                    stream.flush()
                    os.fsync(stream.fileno())
                    stream.close()
                    tmp.replace(self.path)
                finally:
                    tmp.unlink(missing_ok=True)
            return merged
