"""本地模型渠道的配置字段、预设与对前端公开的视图。"""

from ipaddress import ip_address
from sqlite3 import Connection, Row
from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, Field, StringConstraints, field_validator

from app.common import ApiError
from app.config import public_settings
from app.models import Identifier, StrictModel

CommercialProviderType = Literal["openai_images", "openai_chat_image", "gemini_native"]
ProviderType = Literal["openai_images", "openai_chat_image", "gemini_native", "local_cli"]
Text = Annotated[str, StringConstraints(strip_whitespace=True, max_length=512)]

# 中转站地址由用户填写。官方渠道的模型标识及协议也可按用户的账户调整。
PRESETS = (
    ("nano_banana", "Nano Banana", "openai_chat_image", "", "gemini-2.5-flash-image-preview", True),
    ("seedream", "Seedream", "openai_images", "https://ark.cn-beijing.volces.com/api/v3",
     "doubao-seedream-3-0-t2i-250415", False),
    ("gpt_image", "GPT-Image", "openai_images", "https://api.openai.com/v1", "gpt-image-2", True),
    ("flux_pro", "FLUX Pro", "openai_images", "", "flux-pro-1.1", False),
)
PRESET_IDS = {p[0] for p in PRESETS}


class EndpointUpdate(StrictModel):
    name: Identifier | None = None
    provider_type: CommercialProviderType | None = None
    base_url: str | None = Field(default=None, max_length=2048)
    api_key: str | None = Field(default=None, max_length=4096)
    model_name: Text | None = None
    supports_reference_image: bool | None = None
    enabled: bool | None = None

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value: str | None):
        if value is None:
            return None
        value = value.strip().rstrip("/")
        if not value:
            return ""
        parsed = urlsplit(value)
        host = parsed.hostname
        if (parsed.scheme not in {"http", "https"} or not host or parsed.username is not None
                or parsed.password is not None or parsed.query or parsed.fragment or "\\" in value
                or any(character.isspace() or ord(character) < 32 for character in value)):
            raise ValueError("请填写完整接口根地址，不要包含用户名、密钥或查询参数。")
        # Accessing port validates malformed or out-of-range ports.
        if parsed.port == 0:
            raise ValueError("端口无效。")
        if parsed.scheme == "http":
            try:
                loopback = ip_address(host).is_loopback
            except ValueError:
                loopback = host.rstrip(".").lower() == "localhost"
            if not loopback:
                raise ValueError("远程渠道请使用 HTTPS；本机服务可使用 HTTP。")
        return value

    @field_validator("api_key")
    @classmethod
    def validate_key(cls, value: str | None):
        if value is None:
            return None
        value = value.strip()
        if any(ord(char) < 32 or ord(char) == 127 for char in value):
            raise ValueError("密钥包含无法使用的字符。")
        return value


class PublicEndpoint(BaseModel):
    id: str
    name: str
    provider_type: ProviderType
    base_url: str
    api_key: str
    model_name: str
    supports_reference_image: bool
    enabled: bool
    is_configured: bool


class ModelCheckDetail(BaseModel):
    model_name: str
    provider_type: ProviderType
    message: str


class ModelCheck(BaseModel):
    connected: bool
    detail: ModelCheckDetail


def endpoint_configured(endpoint) -> bool:
    return bool(endpoint["base_url"] and endpoint["api_key"] and endpoint["model_name"])


def public_endpoint(row: Row) -> dict:
    masked = public_settings(dict(row))
    return PublicEndpoint(**masked, is_configured=endpoint_configured(row)).model_dump()


def require_endpoint(conn: Connection, model_id: str) -> Row:
    row = conn.execute("SELECT * FROM model_endpoints WHERE id = ?", (model_id,)).fetchone()
    if row is None:
        raise ApiError(404, "MODEL_NOT_FOUND", "找不到这个模型渠道。")
    return row


def url_origin(url: str) -> tuple:
    parts = urlsplit(url)
    return parts.scheme, parts.hostname, parts.port or (443 if parts.scheme == "https" else 80)
