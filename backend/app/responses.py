"""用于 /docs 和前端联调的 API 响应类型。"""

from typing import Any, Generic, Literal, TypeVar

from pydantic import BaseModel

from app.models import ExecutionMode, NodeField


Data = TypeVar("Data")


class Success(BaseModel, Generic[Data]):
    ok: Literal[True]
    data: Data


class ErrorBody(BaseModel):
    code: str
    message: str
    detail: Any | None = None


class Failure(BaseModel):
    ok: Literal[False]
    error: ErrorBody


class Health(BaseModel):
    active_tasks: int = 0
    mode: Literal["mock", "live"]
    version: str


class Settings(BaseModel):
    base_url: str
    mock_mode: bool
    api_key: str
    vault_server_url: str = ""


class ConnectionCheck(BaseModel):
    connected: bool
    account: dict[str, Any]


class ResourceId(BaseModel):
    id: str


class Project(ResourceId):
    kind: Literal["canvas", "creation_stream"]
    name: str
    description: str
    cover_asset_id: str | None
    cover_url: str | None
    image_count: int
    created_at: str
    updated_at: str


class Template(ResourceId):
    revision: int
    custom_form: bool
    cover_url: str
    name: str
    category: Literal["spatial", "graphic", "refine"]
    description: str
    execution_mode: ExecutionMode
    runninghub_id: str | None
    model_id: str | None = None
    is_bound: bool
    builtin_routing: bool
    workflow_ids: dict[str, str]
    field_mappings: dict[str, NodeField]
    ui_schema: dict[str, Any]


class Asset(ResourceId):
    project_id: str
    kind: Literal["upload", "mask", "output"]
    url: str
    width: int
    height: int
    mime_type: str
    is_adopted: bool
    parent_asset_id: str | None
    source_task_id: str | None
    created_at: str


class Task(ResourceId):
    client_request_id: str
    model_id: str | None = None
    workflow_code: str | None = None
    workflow_name: str | None = None
    runninghub_id: str | None = None
    submitted_prompt: str | None = None
    project_id: str
    template_id: str
    source_node_id: str | None
    parent_asset_id: str | None
    inputs: dict[str, Any]
    effective_inputs: dict[str, Any]
    execution_mode: ExecutionMode
    status: Literal["queued", "running", "succeeded", "failed"]
    progress: int
    remote_task_id: str | None
    error_message: str | None
    error_code: str | None = None
    candidate_count: int = 0
    cost_info: dict[str, Any]
    output_asset_ids: list[str]
    output_assets: list[Asset]
    created_at: str
    updated_at: str


class Canvas(BaseModel):
    project_id: str
    revision: int
    viewport: dict[str, Any]
    nodes: list[dict[str, Any]]
    edges: list[dict[str, Any]]
