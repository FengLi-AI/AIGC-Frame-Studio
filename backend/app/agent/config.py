"""Dify credentials live outside RunningHub / LLM settings and the public UI."""
import json
import os
import re
import tempfile
from dataclasses import dataclass, field
from hashlib import sha256
from pathlib import Path
from threading import Lock
from typing import Literal
from urllib.parse import urlsplit

from pydantic import Field

from app.common import ApiError
from app.models import StrictModel

CLOUD = "https://api.dify.ai/v1"


class ConfigUpdate(StrictModel):
    mode: Literal["dify"] = "dify"
    dify_base_url: str | None = Field(None, max_length=512)
    dify_api_key: str | None = Field(None, max_length=512)
    clear_key: bool = False


@dataclass(frozen=True)
class Connection:
    url: str
    key: str = field(repr=False)

    @property
    def scope(self) -> str:
        return sha256((self.url + "\0" + self.key).encode()).hexdigest()

    def public(self) -> dict:
        return {"mode": "dify", "dify_base_url": self.url, "dify_configured": bool(self.key),
                "dify_api_key": "app-****" + self.key[-4:] if self.key else ""}

    def require(self):
        if not self.key:
            raise ApiError(409, "DIFY_NOT_CONFIGURED", "请先由管理员在「设置 → 设计助手」连接 Dify。")
        return self


def validate(url: str, key: str) -> Connection:
    if not isinstance(url, str) or not isinstance(key, str):
        raise ApiError(500, "DIFY_CONFIG_ERROR", "无法读取本机设计助手设置。")
    # Extra endpoints must be explicitly trusted by the local service owner.
    extra = os.getenv("AIGC_DIFY_BASE_URL", "").strip().rstrip("/")
    if url not in {CLOUD, extra} or not url.startswith(("https://", "http://127.0.0.1:", "http://localhost:")):
        raise ApiError(422, "INVALID_DIFY_URL", "请选择 Dify Cloud 或由服务端指定的 Dify 地址。")
    try:
        parts = urlsplit(url)
        valid = parts.hostname and not (parts.query or parts.fragment or parts.username or parts.password)
        if not valid or parts.port == 0:
            raise ValueError
    except ValueError:
        raise ApiError(422, "INVALID_DIFY_URL", "Dify 地址无效。") from None
    if key and not re.fullmatch(r"app-[A-Za-z0-9._~-]{8,480}", key):
        raise ApiError(422, "INVALID_DIFY_KEY", "请使用以 app- 开头的 Dify 应用密钥。")
    return Connection(url, key)


class AgentConfig:
    def __init__(self, path: Path):
        self.path = path
        self.lock = Lock()

    def get(self) -> Connection:
        try:
            raw = json.loads(self.path.read_text(encoding="utf-8"))
            return validate(raw["dify_base_url"], raw["dify_api_key"])
        except FileNotFoundError:
            return Connection(CLOUD, "")
        except (ValueError, TypeError, KeyError, OSError):
            raise ApiError(500, "DIFY_CONFIG_ERROR", "无法读取本机设计助手设置。") from None

    def update(self, body: ConfigUpdate) -> Connection:
        with self.lock:
            old = self.get()
            url = (body.dify_base_url or old.url).strip().rstrip("/")
            supplied = (body.dify_api_key or "").strip()
            if supplied == old.public()["dify_api_key"]:
                supplied = ""
            if url != old.url and old.key and not body.clear_key and (not supplied or supplied == old.key):
                raise ApiError(422, "DIFY_KEY_REQUIRED", "更换服务时请同时更换应用密钥。")
            new = validate(url, "" if body.clear_key else supplied or old.key)
            with tempfile.NamedTemporaryFile(mode="w", dir=self.path.parent, delete=False) as stream:
                temp = Path(stream.name)
                try:
                    json.dump({"dify_base_url": new.url, "dify_api_key": new.key}, stream)
                    stream.flush()
                    os.fsync(stream.fileno())
                    stream.close()
                    temp.replace(self.path)
                finally:
                    temp.unlink(missing_ok=True)
            return new
