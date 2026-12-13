from typing import Annotated, Literal
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field, StringConstraints, field_validator, model_validator


Identifier = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=256)]
ExecutionMode = Literal["mock", "runninghub_workflow", "runninghub_webapp", "model_api", "local_cli", "comfyui"]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid")


class NodeField(StrictModel):
    nodeId: Identifier
    fieldName: Identifier


class TemplateBinding(StrictModel):
    execution_mode: ExecutionMode
    runninghub_id: str | None = Field(default=None, max_length=256)
    model_id: Identifier | None = None
    field_mappings: dict[Identifier, NodeField] = Field(default_factory=dict)

    @model_validator(mode="after")
    def validate_binding(self):
        if self.execution_mode == "comfyui":
            raise ValueError("请使用工作流编辑器导入 ComfyUI 节点。")
        self.runninghub_id = (self.runninghub_id or "").strip() or None
        if self.execution_mode in ("model_api", "local_cli"):
            if self.model_id and self.runninghub_id and self.model_id != self.runninghub_id:
                raise ValueError("两个绑定字段指定了不同的模型渠道。")
            self.runninghub_id = self.model_id or self.runninghub_id
            if not self.runninghub_id:
                raise ValueError("请选择模型渠道。")
        elif self.model_id is not None:
            raise ValueError("仅商业模型或本机 CLI 绑定可以指定 model_id。")
        elif self.execution_mode != "mock" and not self.runninghub_id:
            raise ValueError("请选择真实工作流或应用编号。")
        if self.execution_mode not in ("model_api", "local_cli") and "field_mappings" not in self.model_fields_set:
            raise ValueError("请提供模板的字段映射。")
        targets = [(field.nodeId, field.fieldName) for field in self.field_mappings.values()]
        if len(targets) != len(set(targets)):
            raise ValueError("一个节点字段只能绑定一个表单输入。")
        return self


class SettingsUpdate(StrictModel):
    api_key: str | None = Field(default=None, max_length=4096)
    base_url: str | None = None
    mock_mode: bool | None = None
    vault_server_url: str | None = Field(default=None, max_length=2048)

    @field_validator("vault_server_url")
    @classmethod
    def validate_vault_url(cls, value: str | None):
        if value is None or not value.strip():
            return "" if value is not None else None
        value = value.strip()
        url = urlsplit(value)
        if (url.scheme not in {"http", "https"} or not url.hostname or url.port == 0
                or url.username is not None or url.password is not None or url.query or url.fragment
                or "\\" in value or any(c.isspace() or ord(c) < 32 for c in value)):
            raise ValueError("请填写资产库服务的 HTTP 或 HTTPS 地址。")
        return value.rstrip("/")

    @field_validator("base_url")
    @classmethod
    def official_origin(cls, value: str | None) -> str | None:
        if value is None:
            return value
        parts = urlsplit(value.strip())
        domains = {"runninghub.cn", "www.runninghub.cn", "runninghub.ai", "www.runninghub.ai"}
        if (parts.scheme != "https" or parts.netloc.lower() not in domains
                or parts.query or parts.fragment or parts.path not in ("", "/")):
            raise ValueError("请选择 RunningHub 官方国内站或国际站的 HTTPS 地址。")
        return "https://www." + parts.hostname.removeprefix("www.")
