"""Resolve the execution channel once, before a generation request enters the queue."""

from dataclasses import dataclass

from ..cli_providers import CLI_MODEL_IDS, list_cli_models, require_cli_endpoint
from ..common import ApiError
from ..model_endpoints import endpoint_configured, require_endpoint
from .commercial_client import single_text_image_only

RUNNINGHUB_MODES = {"runninghub_workflow", "runninghub_webapp"}
_ENDPOINT_FIELDS = ("id", "name", "provider_type", "base_url", "model_name", "supports_reference_image")


@dataclass(frozen=True)
class TaskRoute:
    mode: str
    model_id: str | None = None
    endpoint: dict | None = None


def select_route(conn, settings, template, explicit_model_id, reference_count, batch_size):
    template_mode = template["execution_mode"]
    target = template["runninghub_id"]
    model_id = explicit_model_id or (target if template_mode in ("model_api", "local_cli") else None)
    if settings["mock_mode"]:
        return TaskRoute("mock", model_id)
    if template_mode == "comfyui":
        return TaskRoute("comfyui")
    if model_id is None and template["id"] == "free_create":
        # Prefer the operator's enabled local subscription before a metered API.
        channels = conn.execute("SELECT * FROM model_endpoints ORDER BY rowid").fetchall()
        commercial_ids = {row["id"] for row in channels}
        for cli in list_cli_models(conn):
            if (cli["id"] not in commercial_ids and cli["enabled"] and cli["is_configured"]
                    and reference_count <= cli["max_reference_images"]):
                model_id = cli["id"]
                break
        if model_id is None:
            for row in channels:
                if not row["enabled"] or not endpoint_configured(row) or (reference_count and not row["supports_reference_image"]):
                    continue
                if (batch_size != 1 or reference_count) and single_text_image_only(
                    row["provider_type"], row["base_url"], row["model_name"]
                ):
                    continue
                model_id = row["id"]
                break

    if model_id:
        row = conn.execute("SELECT * FROM model_endpoints WHERE id=?", (model_id,)).fetchone()
        # v1.1 allowed any user-defined commercial ID. Never reinterpret a
        # stored commercial binding or a colliding explicit ID as a CLI.
        bound_cli = explicit_model_id is None and template_mode == "local_cli"
        if bound_cli or (model_id in CLI_MODEL_IDS and row is None and (explicit_model_id or template_mode != "model_api")):
            endpoint = require_cli_endpoint(conn, model_id)
            if reference_count > endpoint["max_reference_images"]:
                raise ApiError(422, "CLI_REFERENCE_LIMIT", f"所选本机渠道最多支持 {endpoint['max_reference_images']} 张参考图。")
            return TaskRoute("local_cli", model_id, endpoint)
        if row is None:
            raise ApiError(404, "MODEL_NOT_FOUND", "找不到这个模型渠道。")
        if explicit_model_id and not row["enabled"]:
            raise ApiError(422, "MODEL_DISABLED", "该模型未在画布中启用，请选择其他模型或在设置中启用。")
        if not endpoint_configured(row):
            raise ApiError(422, "MODEL_NOT_CONFIGURED", "请先在设置中补全该模型的地址、名称和 API Key。")
        if reference_count and not row["supports_reference_image"]:
            raise ApiError(422, "MODEL_REFERENCE_UNSUPPORTED", "该模型不支持参考图，请选择支持图生图的渠道。")
        snapshot = {key: row[key] for key in _ENDPOINT_FIELDS}
        return TaskRoute("model_api", model_id, snapshot)
    if template_mode in RUNNINGHUB_MODES and target and settings["api_key"]:
        return TaskRoute(template_mode)
    return TaskRoute("mock")


def endpoint_for_execution(conn, snapshot):
    """Attach the current credential only if it still belongs to the selected API."""
    row = require_endpoint(conn, snapshot["id"])
    if row["base_url"] != snapshot["base_url"] or row["provider_type"] != snapshot["provider_type"]:
        raise ApiError(409, "MODEL_ENDPOINT_CHANGED", "排队期间模型渠道的地址或协议已变更，请重新确认生成设置。")
    if not row["api_key"]:
        raise ApiError(422, "MODEL_NOT_CONFIGURED", "模型渠道的 API Key 已移除，请检查设置。")
    return {**snapshot, "api_key": row["api_key"]}
