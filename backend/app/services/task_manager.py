"""SQLite-backed job execution for the local, single-worker service."""

import asyncio
from collections import defaultdict
import json
import logging
import os
from pathlib import Path
import re
import sqlite3

from PIL import Image

from ..common import ApiError, asset_dict, new_id, now, require_project, run_file_operation
from ..cli_providers import require_cli_endpoint
from ..template_data import LEGACY_FIELDS_BY_TEMPLATE
from ..workflow_specs import workflow_binding
from . import mock_runner
from .comfy_client import ComfyClient, mapped_graph, UNKNOWN as COMFY_UNCERTAIN
from .cli_runner import generate_cli
from .cli_choices import SelectionRequired, read_choice, candidate_path
from .image_sizes import RESOLUTION_EDGES
from .task_images import IMAGE_KEYS, asset_refs as _asset_refs, normalize_image_inputs
from .commercial_client import CommercialClient, CommercialError, CommercialSubmissionUncertain
from .model_router import RUNNINGHUB_MODES, endpoint_for_execution, select_route
from .prompt_translation import has_english_description, translate_prompt
from .runninghub_presets import ENGLISH_WORKFLOWS, WORKFLOW_IDS, build_preset_nodes, preset_inputs, select_workflow
from .runninghub_client import RunningHubClient, RunningHubError, SubmissionUncertain, build_nodes

logger = logging.getLogger(__name__)
POLL_SECONDS = 2
UNCERTAIN_MESSAGE = "提交时未能确认 RunningHub 任务号。为避免重复扣费，请先到 RunningHub 核对任务记录。"
COMMERCIAL_UNCERTAIN = "商业模型的提交结果尚未确认，请先到模型服务商核对请求记录，避免重复扣费。"
COMMERCIAL_FIELDS = {"prompt", "style", "background", "strength", "mode", "batch_size", "aspect_ratio"}


def _dump(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _effective_inputs(task, inputs, binding):
    if "effective_inputs" in binding:
        return binding["effective_inputs"]
    defaults = binding.get("defaults", {})
    values = {**defaults, **inputs}
    if task["execution_mode"] == "mock":
        return values
    return {key: value for key, value in values.items()
            if value is not None and not (isinstance(value, str) and not value.strip())}


def _task_dict(row, outputs):
    task = dict(row)
    task["inputs"] = json.loads(task.pop("params_json"))
    binding = json.loads(task["binding_json"])
    task["effective_inputs"] = _effective_inputs(task, task["inputs"], binding)
    task["workflow_code"] = binding.get("workflow_code")
    task["workflow_name"] = binding.get("workflow_name")
    task["runninghub_id"] = binding.get("runninghub_id") if task["execution_mode"] in RUNNINGHUB_MODES else None
    task["submitted_prompt"] = binding.get("submitted_prompt")
    task["error_code"] = binding.get("error_code")
    task["candidate_count"] = len(binding.get("cli_choices", [])) if task["phase"] == "cli_choices" else 0
    task["cost_info"] = json.loads(task.pop("cost_info_json") or "{}")
    task["output_asset_ids"] = json.loads(task.pop("output_asset_ids_json") or "[]")
    task["output_assets"] = outputs
    for internal in ("binding_json", "phase", "provider_base_url"):
        task.pop(internal)
    return task


def read_task(conn, task_id):
    row = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
    if row is None:
        raise ApiError(404, "TASK_NOT_FOUND", "生成任务不存在。")
    outputs = conn.execute("SELECT * FROM assets WHERE source_task_id=? ORDER BY rowid", (task_id,))
    return _task_dict(row, [asset_dict(asset) for asset in outputs])


def existing_task_for_request(conn, request_id, project_id):
    row = conn.execute("SELECT id, project_id FROM tasks WHERE client_request_id=?", (request_id,)).fetchone()
    if row is None:
        return None
    if row["project_id"] != project_id:
        raise ApiError(409, "REQUEST_ID_PROJECT_CONFLICT", "此请求号已用于其他空间，请为新任务生成新的请求号。")
    return read_task(conn, row["id"])


def list_project_tasks(conn, project_id):
    require_project(conn, project_id)
    outputs = defaultdict(list)
    for asset in conn.execute(
        "SELECT * FROM assets WHERE project_id=? AND source_task_id IS NOT NULL ORDER BY rowid",
        (project_id,),
    ):
        outputs[asset["source_task_id"]].append(asset_dict(asset))
    tasks = conn.execute(
        "SELECT * FROM tasks WHERE project_id=? ORDER BY created_at DESC, rowid DESC", (project_id,)
    )
    return [_task_dict(row, outputs[row["id"]]) for row in tasks]


def _validate_form(fields, inputs, defaults, mode, mappings, model_fields=COMMERCIAL_FIELDS):
    values = {**defaults, **inputs}
    refs = _asset_refs(inputs)
    for key, value in refs.items():
        values[key + "_asset_id"] = value
    for field in fields:
        key = field["key"]
        condition = field.get("required_if", {})
        required = field.get("required") or (condition and all(
            values.get(k) == v for k, v in condition.items()
        ))
        value = values.get(key)
        if required and (value is None or (isinstance(value, str) and not value.strip())):
            raise ApiError(422, "MISSING_TEMPLATE_INPUT", f"请填写或上传「{field['label']}」。")
        if value is not None and field["type"] == "slider":
            if type(value) not in (int, float) or not field["min"] <= value <= field["max"]:
                raise ApiError(422, "INVALID_INPUT_RANGE",
                               f"「{field['label']}」应介于 {field['min']} 与 {field['max']} 之间。")
        if value is not None and field.get("options") and value not in field["options"]:
            raise ApiError(422, "INVALID_OPTION", f"请选择有效的「{field['label']}」。")
        if value is not None and field["type"] == "textarea" and not isinstance(value, str):
            raise ApiError(422, "INVALID_TEMPLATE_INPUT", f"「{field['label']}」需要填写文字。")
    if mode in ("model_api", "local_cli"):
        if mode == "local_cli" and ("mask_image" in refs or inputs.get("mode") == "inpaint"):
            raise ApiError(422, "CLI_MASK_UNSUPPORTED", "本机模型渠道不支持精确遮罩重绘，请选择支持遮罩的编辑渠道。")
        if "reference_image" in refs and "style_image" in refs and refs["reference_image"] != refs["style_image"]:
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "风格参考图的两个字段指定了不同素材。")
        for key, value in inputs.items():
            if value is None or (isinstance(value, str) and not value.strip()):
                continue
            if key not in model_fields and key != "reference_image_asset_ids" and key.removesuffix("_asset_id") not in IMAGE_KEYS:
                raise ApiError(422, "UNSUPPORTED_MODEL_INPUT", f"该模型渠道不支持参数 {key}。")
    if mode in RUNNINGHUB_MODES:
        for key, value in inputs.items():
            if value is None or (isinstance(value, str) and not value.strip()):
                continue
            field = key.removesuffix("_asset_id")
            if key in mappings or (field in refs and (field in mappings or field + "_asset_id" in mappings)):
                continue
            if ("reference_image_asset_ids" in mappings and field in refs and field != "mask_image"
                    and refs[field] in inputs.get("reference_image_asset_ids", [])):
                continue
            raise ApiError(422, "MISSING_FIELD_MAPPING",
                           f"请先在模板设置中为 {key} 绑定 RunningHub 节点和字段。")


def _validate_inputs(conn, project_id, inputs, parent):
    refs = _asset_refs(inputs)
    for field, asset_id in [*refs.items(), ("parent", parent)]:
        if asset_id is None:
            continue
        asset = conn.execute(
            "SELECT kind FROM assets WHERE id=? AND project_id=?", (asset_id, project_id)
        ).fetchone()
        if asset is None:
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "输入素材必须属于当前项目。")
        if (field == "mask_image") != (asset["kind"] == "mask"):
            raise ApiError(422, "INVALID_ASSET_KIND", "原图与遮罩需要使用各自对应的素材类型。")
    count = inputs.get("batch_size", 1)
    if type(count) is not int or not 1 <= count <= 4:
        raise ApiError(422, "INVALID_BATCH_SIZE", "每次出图张数应为 1 至 4。")
    ratio = inputs.get("aspect_ratio", "1:1")
    if not isinstance(ratio, str) or not re.fullmatch(r"[1-9]\d{0,3}:[1-9]\d{0,3}", ratio):
        raise ApiError(422, "INVALID_ASPECT_RATIO", "图片比例请使用 16:9、3:4 等格式。")
    return parent or refs.get("base_image") or next((v for k, v in refs.items() if k != "mask_image"), None)


def _compatible_form(template_id, fields):
    # Older callers can still send legacy controls. The updated form also offers
    # valid new ratios, styles and refinement modes on the same generic controls.
    choices = {field["key"]: field.get("options", []) for field in fields}
    return [
        {**field, "options": [*field["options"], *choices.get(field["key"], [])]}
        if "options" in field else field
        for field in LEGACY_FIELDS_BY_TEMPLATE[template_id]
    ]


def _direct_model_inputs(inputs, fields):
    values = dict(inputs)
    if values.get("aspect_ratio") == "1:1 (Square)":
        values["aspect_ratio"] = "1:1"
    if values.get("mode") == "upscale":
        if values.get("new_resolution") is not None:
            raise ApiError(422, "UNSUPPORTED_MODEL_INPUT",
                           "指定像素尺寸的放大需选择模板自动路由；直调模型可使用不指定尺寸的全局优化。")
        values["mode"] = "global"
    if values.get("mode") == "edit":
        # This branch means natural-language edits to the whole reference, not a
        # masked edit. Suppress the legacy 'global' upscale instruction as well.
        values["mode"] = None
    # Generic clients do not accept RH node parameters. Ignore only the
    # unchanged initial widget values sent by the UI, and flag actual overrides.
    values.pop("engine", None)
    for field in fields:
        key = field["key"]
        if key not in {"denoise", "guidance", "resolution", "style_weight", "new_resolution"} or key not in values:
            continue
        if values[key] is not None and values[key] != field.get("default"):
            raise ApiError(422, "UNSUPPORTED_MODEL_INPUT",
                           f"当前直调模型不支持「{field['label']}」，请恢复默认值或选择模板自动路由。")
        values.pop(key)
    return values


def _check_expected_route(expected, route, binding):
    """An older tab must not turn a mock into a paid call or switch vendors silently."""
    if expected is None:  # Legacy front ends do not send an estimate.
        return
    target = None
    if route.mode in RUNNINGHUB_MODES:
        target = binding["runninghub_id"]
    elif route.mode != "mock":
        target = route.model_id
    if expected["execution_mode"] != route.mode or expected.get("target_id") != target:
        raise ApiError(409, "GENERATION_ROUTE_CHANGED",
                       "生成渠道或模式已变更，本次未提交。请核对最新渠道与费用提示后再生成。")


def _task_binding(template, route, inputs):
    if template["workflow_config_json"]:
        return workflow_binding(template, inputs, route.mode != "mock")
    if template["builtin_routing"] and route.mode == "runninghub_workflow":
        code = select_workflow(template["id"], inputs)
        prepared = preset_inputs(code, inputs)
        used_ids = set(_asset_refs(prepared).values())
        if any(asset_id not in used_ids for asset_id in _asset_refs(inputs).values()):
            raise ApiError(422, "UNUSED_PRESET_IMAGE", "本次工作流没有对应的图片输入，请移除多余的素材。")
        return {"workflow_code": code, "runninghub_id": WORKFLOW_IDS[code], "effective_inputs": prepared}

    if template["id"] == "free_create":
        defaults = {"aspect_ratio": "1:1", "batch_size": 1, "resolution": "2K"}
        resolution = inputs.get("resolution", defaults["resolution"])
        if not isinstance(resolution, str) or resolution not in RESOLUTION_EDGES:
            raise ApiError(422, "INVALID_RESOLUTION", "自由创作分辨率请选择 1K、2K 或 4K。")
        _validate_form([{"key": "prompt", "type": "textarea", "label": "画面描述", "required": True}],
                       inputs, defaults, route.mode, {}, model_fields=COMMERCIAL_FIELDS | {"resolution"})
        binding = {"effective_inputs": {**defaults, **inputs}}
        if route.endpoint is not None:
            binding["endpoint"] = route.endpoint
        return binding

    schema = json.loads(template["ui_schema_json"])["fields"]
    fields = schema
    values = inputs
    if template["builtin_routing"]:
        if route.mode in ("model_api", "local_cli"):
            values = _direct_model_inputs(inputs, fields)
        elif route.mode == "mock" and inputs.get("aspect_ratio") == "1:1 (Square)":
            values = {**inputs, "aspect_ratio": "1:1"}
        fields = _compatible_form(template["id"], fields)
    defaults = {field["key"]: field["default"] for field in fields if "default" in field}
    if template["builtin_routing"] and route.mode in ("model_api", "local_cli"):
        current_keys = {field["key"] for field in schema}
        legacy_keys = {field["key"] for field in fields}
        if inputs.keys() & (current_keys - legacy_keys):
            # An updated template form can be recognized by its new controls.
            # Do not silently inject retired style, strength or background values.
            defaults = {field["key"]: field["default"] for field in schema
                        if field["key"] in COMMERCIAL_FIELDS and "default" in field}
            if template["id"] == "concept_generate" and _asset_refs(inputs):
                defaults.pop("aspect_ratio", None)
            if template["id"] == "graphic_asset_icon":
                defaults["background"] = "尝试抠图透明底"
    mappings = json.loads(template["field_mappings_json"])
    _validate_form(fields, values, defaults, route.mode, mappings)
    if route.endpoint is not None:
        merged = {**defaults, **values}
        effective = {k: v for k, v in merged.items() if v is not None and not (isinstance(v, str) and not v.strip())}
        return {"endpoint": route.endpoint, "effective_inputs": effective}
    if route.mode in RUNNINGHUB_MODES:
        defaults = {key: value for key, value in defaults.items() if key in mappings}
    if values is not inputs:
        return {"effective_inputs": {**defaults, **values}}
    return {"runninghub_id": template["runninghub_id"], "field_mappings": mappings, "defaults": defaults}


class TaskManager:
    def __init__(self, app):
        self.app = app
        self.db = app.state.db
        self.storage = Path(app.state.storage)
        self.jobs = set()
        self.slots = asyncio.Semaphore(4)
        self.choice_lock = asyncio.Lock()
        self.lock_file = None

    async def start(self):
        # A second worker doing startup recovery while the first is submitting a
        # paid job cannot distinguish a live HTTP request from a crashed process.
        lock_file = (self.storage / ".task-worker.lock").open("a+b")
        try:
            if os.name == "nt":
                import msvcrt
                lock_file.seek(0)
                msvcrt.locking(lock_file.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl
                fcntl.flock(lock_file, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            lock_file.close()
            raise RuntimeError("此 storage 目录已由另一个后端进程使用。") from exc
        self.lock_file = lock_file
        try:
            # Schema migrations change how a running worker interprets its queue.
            # Migrate only after owning the same lock that protects paid submissions.
            self.db.initialize()
            with self.db.write() as conn:
                conn.execute(
                    """UPDATE tasks SET status='failed', phase='uncertain',
                           error_message=CASE WHEN execution_mode='comfyui' THEN ? ELSE ? END, updated_at=?
                       WHERE status IN ('queued','running') AND phase='submitting' AND remote_task_id IS NULL""",
                    (COMFY_UNCERTAIN, UNCERTAIN_MESSAGE, now()),
                )
                pending = conn.execute(
                    "SELECT id FROM tasks WHERE status IN ('queued','running') ORDER BY created_at, rowid"
                ).fetchall()
            # A crash immediately after asset publication can leave a temporary
            # provider receipt. Only active tasks still need their receipts.
            active_ids = {row["id"] for row in pending}
            for receipt in (self.storage / "outputs").glob("task_*.response.json"):
                if receipt.name.removesuffix(".response.json") not in active_ids:
                    receipt.unlink(missing_ok=True)
            for row in pending:
                self._schedule(row["id"])
        except BaseException:
            await self.stop()
            raise

    async def stop(self):
        jobs = list(self.jobs)
        for job in jobs:
            job.cancel()
        await asyncio.gather(*jobs, return_exceptions=True)
        if self.lock_file:
            self.lock_file.close()
            self.lock_file = None

    def submit(self, body):
        with self.db.write() as conn:
            project_id = body["project_id"]
            previous = existing_task_for_request(conn, body["client_request_id"], project_id)
            if previous is not None:
                return previous
            result = self.enqueue(conn, body)
        self.schedule([result])
        return result

    def enqueue(self, conn, body):
        """Validate and insert in the caller's transaction. Schedule only after commit."""
        project_id = body["project_id"]
        require_project(conn, project_id)
        template = conn.execute("SELECT * FROM templates WHERE id=?", (body["template_id"],)).fetchone()
        if template is None or template["archived"]:
            raise ApiError(404, "TEMPLATE_NOT_FOUND", "工作流已删除或不存在，请切换到其他工作流。")
        expected = body.get("expected_route") or {}
        if expected.get("revision") is not None and expected["revision"] != template["revision"]:
            raise ApiError(409, "GENERATION_ROUTE_CHANGED", "工作流参数已变更，本次未提交。请核对新表单。")
        if template["workflow_config_json"] and body.get("model_id"):
            raise ApiError(422, "INVALID_WORKFLOW", "节点工作流请使用管理员绑定的执行渠道。")
        inputs = body["inputs"]
        try:
            raw_inputs = _dump(inputs)
        except (ValueError, TypeError):
            raise ApiError(422, "INVALID_INPUT", "输入参数包含无效数值。") from None
        settings = self.app.state.settings.get()
        # Managed workflows have a fixed channel. Validate their entire form
        # before resolving any legacy image aliases or inferring a model.
        managed = bool(template["workflow_config_json"])
        normalized = inputs if managed else normalize_image_inputs(template["id"], inputs)
        reference_count = 0 if managed else len(set(_asset_refs(normalized).values()))
        route = select_route(conn, settings, template, body.get("model_id"), reference_count, normalized.get("batch_size", 1))
        if not managed and route.mode in RUNNINGHUB_MODES and not template["builtin_routing"]:
            mappings = json.loads(template["field_mappings_json"])
            images = normalized.get("reference_image_asset_ids")
            if images is not None and "reference_image_asset_ids" not in mappings:
                named = _asset_refs({k: v for k, v in normalized.items() if k != "reference_image_asset_ids"})
                if not set(images).issubset(named.values()):
                    raise ApiError(422, "MISSING_FIELD_MAPPING", "请为额外的参考图配置工作流节点映射。")
                normalized.pop("reference_image_asset_ids")
        binding = _task_binding(template, route, normalized)
        _check_expected_route(body.get("expected_route"), route, binding)
        if normalized != inputs and "effective_inputs" not in binding:
            binding["effective_inputs"] = {**binding["defaults"], **normalized}
        parent = _validate_inputs(conn, project_id, binding.get("effective_inputs", inputs), body["parent_asset_id"])
        provider_url = route.endpoint["base_url"] if route.endpoint else binding.get("comfy_url", settings["base_url"])
        task_id, stamp = new_id("task"), now()
        conn.execute(
            """INSERT INTO tasks
               (id, client_request_id, project_id, template_id, source_node_id, parent_asset_id,
                params_json, status, progress, output_asset_ids_json, cost_info_json, execution_mode,
                binding_json, provider_base_url, model_id, phase, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'queued', 0, '[]', '{}', ?, ?, ?, ?, 'queued', ?, ?)""",
            (task_id, body["client_request_id"], project_id, template["id"], body["source_node_id"],
             parent, raw_inputs, route.mode, _dump(binding), provider_url, route.model_id, stamp, stamp),
        )
        return read_task(conn, task_id)

    def schedule(self, tasks):
        for task in tasks:
            self._schedule(task["id"])

    def _schedule(self, task_id):
        job = asyncio.create_task(self._run(task_id), name=task_id)
        self.jobs.add(job)
        job.add_done_callback(self.jobs.discard)

    def _update(self, task_id, **fields):
        # Column names come only from this module. All data travels as SQL parameters.
        fields["updated_at"] = now()
        columns = ", ".join(f"{key}=?" for key in fields)
        with self.db.write() as conn:
            conn.execute(f"UPDATE tasks SET {columns} WHERE id=?", (*fields.values(), task_id))

    def _input_paths(self, task, inputs):
        with self.db.read() as conn:
            paths = {}
            for field, asset_id in _asset_refs(inputs).items():
                row = conn.execute(
                    "SELECT file_path FROM assets WHERE id=? AND project_id=?", (asset_id, task["project_id"])
                ).fetchone()
                if row is None:
                    raise ValueError("missing asset")
                paths[field] = self.storage / row["file_path"]
            return paths

    async def _run(self, task_id):
        async with self.slots:
            try:
                with self.db.read() as conn:
                    task = conn.execute("SELECT * FROM tasks WHERE id=?", (task_id,)).fetchone()
                if task is None or task["status"] in ("succeeded", "failed"):
                    return
                # If the process died between renaming output files and SQLite commit,
                # these files have no asset records. Rebuild them for this task only.
                if task["phase"] != "cli_submitting":
                    self._remove_outputs(task_id, keep_receipt=task["execution_mode"] == "model_api")
                inputs = _effective_inputs(task, json.loads(task["params_json"]), json.loads(task["binding_json"]))
                self._update(task_id, status="running")
                if task["execution_mode"] == "mock":
                    targets = self._targets(task_id, inputs.get("batch_size", 1))
                    paths = self._input_paths(task, inputs)
                    previews = list(dict.fromkeys(path for role, path in paths.items() if role != "mask_image"))
                    await mock_runner.render(
                        targets, inputs, task["template_id"], paths.get("base_image"),
                        lambda p: self._update(task_id, progress=p),
                        references=previews if task["template_id"] == "free_create" or inputs.get("reference_image_asset_ids") else [],
                    )
                elif task["execution_mode"] == "comfyui":
                    targets = await self._run_comfy(task, inputs)
                elif task["execution_mode"] == "local_cli":
                    targets = await self._run_cli(task, inputs)
                elif task["execution_mode"] == "model_api":
                    targets = await self._run_commercial(task, inputs)
                else:
                    targets = await self._run_live(task, inputs)
                # Full image decoding can be slow for a 4K batch. Let polling
                # continue, and finish the file/DB transaction before shutdown cleanup.
                await run_file_operation(self._publish, task, targets)
            except SubmissionUncertain:
                self._update(task_id, status="failed", phase="uncertain", error_message=UNCERTAIN_MESSAGE)
            except CommercialSubmissionUncertain:
                self._update(task_id, status="failed", phase="uncertain", error_message=COMMERCIAL_UNCERTAIN)
            except SelectionRequired as exc:
                binding = json.loads(task["binding_json"])
                binding.update(error_code=exc.code, cli_choices=exc.choices)
                self._update(task_id, status="failed", phase="cli_choices",
                             error_message=str(exc), binding_json=_dump(binding))
            except ApiError as exc:
                binding = json.loads(task["binding_json"])
                binding["error_code"] = exc.code
                self._update(task_id, status="failed", phase="failed", error_message=str(exc), binding_json=_dump(binding))
            except (CommercialError, RunningHubError) as exc:
                self._update(task_id, status="failed", phase="failed", error_message=str(exc))
            except (OSError, ValueError, Image.DecompressionBombError, sqlite3.Error):
                logger.exception("任务 %s 本地处理失败", task_id)
                self._update(task_id, status="failed", phase="failed",
                             error_message="本地图片处理或保存失败，请检查图片和存储空间。")
            except Exception:
                logger.exception("任务 %s 执行失败", task_id)
                self._update(task_id, status="failed", phase="failed", error_message="任务处理失败，请检查后端日志。")
            finally:
                with self.db.read() as conn:
                    row = conn.execute("SELECT status, phase FROM tasks WHERE id=?", (task_id,)).fetchone()
                if row and row["status"] == "succeeded":
                    self._receipt(task_id).unlink(missing_ok=True)
                else:
                    active = row is not None and row["status"] in ("queued", "running")
                    if (not active or row["phase"] != "cli_submitting") and not (row and row["phase"] == "cli_choices"):
                        self._remove_outputs(task_id, keep_receipt=active)

    async def choose_local_result(self, task_id, project_id, index):
        async with self.choice_lock:
            return await run_file_operation(self._choose_local_result, task_id, project_id, index)

    def _choose_local_result(self, task_id, project_id, index):
        task, data, _ = read_choice(self.db, self.storage, task_id, project_id, index)
        target = self._targets(task_id, 1)[0].with_suffix(".selected.part")
        # Only the selected copy goes through normal full-image validation and
        # publishing. The unmodified candidate remains retryable on I/O error.
        target.unlink(missing_ok=True)
        try:
            with target.open("xb") as output:
                output.write(data)
            self._publish(task, [target])
        finally:
            target.unlink(missing_ok=True)
        for i in range(len(json.loads(task["binding_json"])["cli_choices"])):
            try:
                candidate_path(self.storage, task_id, i).unlink(missing_ok=True)
            except OSError:
                logger.warning("本机待选副本清理失败，任务 %s", task_id)
        with self.db.read() as conn:
            return read_task(conn, task_id)

    def _targets(self, task_id, count):
        return [self.storage / "outputs" / f"{task_id}.{n}.part" for n in range(count)]

    def _receipt(self, task_id):
        return self.storage / "outputs" / f"{task_id}.response.json"

    def _remove_outputs(self, task_id, keep_receipt=False):
        receipt = self._receipt(task_id)
        for path in receipt.parent.glob(f"{task_id}.*"):
            if not (keep_receipt and path == receipt):
                path.unlink(missing_ok=True)

    async def _run_cli(self, task, inputs):
        task_id = task["id"]
        snapshot = json.loads(task["binding_json"])["endpoint"]
        targets = self._targets(task_id, inputs.get("batch_size", 1))
        if task["phase"] == "cli_submitting":
            # A local CLI can consume subscription credits even if the process
            # disappears. Only finish publishing files already returned to this task.
            for target in targets:
                if not target.is_file():
                    published = [p for p in target.parent.glob(target.stem + ".*") if p.suffix.lower() in
                                 {".png", ".jpg", ".webp", ".gif", ".bmp", ".tif", ".avif"}]
                    if len(published) != 1:
                        raise ApiError(502, "CLI_EXECUTION_FAILED", "本机生成中断，结果未全部保存。请先核对客户端生成记录。")
                    published[0].replace(target)
            return targets
        with self.db.read() as conn:
            current = require_cli_endpoint(conn, snapshot["id"])
        if current["resolved_path"] != snapshot["resolved_path"]:
            raise ApiError(400, "CLI_NOT_FOUND", "排队期间 CLI 路径已变更，请重新确认渠道。")
        paths = list(dict.fromkeys(self._input_paths(task, inputs).values()))
        self._update(task_id, phase="cli_submitting", progress=10)
        await generate_cli(snapshot, inputs, paths, targets)
        return targets

    async def _run_commercial(self, task, inputs):
        task_id = task["id"]
        snapshot = json.loads(task["binding_json"])["endpoint"]
        receipt = self._receipt(task_id)
        if receipt.exists():
            # The response is already local. Saving it needs neither the channel
            # credential nor another paid request (even if the channel was deleted).
            with receipt.open(encoding="utf-8") as stream:
                sources = json.load(stream)
        else:
            if task["phase"] == "commercial_submitting":
                raise CommercialSubmissionUncertain(COMMERCIAL_UNCERTAIN)
            with self.db.read() as conn:
                endpoint = endpoint_for_execution(conn, snapshot)
            # Canonicalize the v1 alias in place in the attachment order.
            references = {("style_image" if role == "reference_image" else role): path
                          for role, path in self._input_paths(task, inputs).items()}
            async with CommercialClient(endpoint) as provider:
                self._update(task_id, phase="commercial_submitting", progress=10)
                sources = await provider.generate(inputs, references)
                # Keep the submit marker until the SQLite publish commits. A crash
                # before this atomic rename leaves the result unknown, never retried.
                temporary = receipt.with_suffix(".tmp")
                with temporary.open("w", encoding="utf-8") as stream:
                    json.dump(sources, stream, ensure_ascii=False)
                    stream.flush()
                    os.fsync(stream.fileno())
                temporary.replace(receipt)
        if not isinstance(sources, list) or not sources:
            raise CommercialError("模型未返回可保存的图片。")
        self._update(task_id, progress=96)
        targets = self._targets(task_id, len(sources))
        async with CommercialClient({**snapshot, "api_key": ""}) as reader:
            for source, target in zip(sources, targets):
                await reader.save_image(source, target)
        return targets

    async def _run_comfy(self, task, inputs):
        binding = json.loads(task["binding_json"])
        task_id, remote_id = task["id"], task["remote_task_id"]
        async with ComfyClient(binding["comfy_url"]) as provider:
            if not remote_id:
                uploads, names = {}, {}
                for field, path in self._input_paths(task, inputs).items():
                    if path not in names:
                        names[path] = await provider.upload(path)
                    uploads[field] = names[path]
                graph = mapped_graph(binding, inputs, uploads)
                self._update(task_id, phase="submitting", progress=5)
                remote_id = await provider.submit(graph, task_id)
                self._update(task_id, phase="polling", progress=10, remote_task_id=remote_id)
            images = await provider.outputs(remote_id, binding["output_node"])
            self._update(task_id, phase="downloading", progress=96)
            targets = self._targets(task_id, len(images))
            for image, target in zip(images, targets):
                await provider.download(image, target)
            return targets

    async def _run_live(self, task, inputs):
        settings = self.app.state.settings.get()
        if not settings["api_key"] or settings["base_url"] != task["provider_base_url"]:
            raise RunningHubError("请检查任务使用的 RunningHub 站点和 API Key。")
        task_id = task["id"]
        async with RunningHubClient(task["provider_base_url"], settings["api_key"]) as provider:
            remote_id = task["remote_task_id"]
            if not remote_id:
                binding = json.loads(task["binding_json"])
                uploaded_paths, uploaded = {}, {}
                for field, path in self._input_paths(task, inputs).items():
                    if path not in uploaded_paths:
                        uploaded_paths[path] = await provider.upload(path)
                    uploaded[field] = uploaded_paths[path]
                code = binding.get("workflow_code")
                if code:
                    translated = await translate_prompt(inputs["prompt"]) if code in ENGLISH_WORKFLOWS else None
                    # WF1 has no translator in its graph. Never spend on its raw
                    # fallback. A previously submitted job must still be polled.
                    if code == "WF1" and not has_english_description(translated):
                        raise ApiError(422, "WF1_ENGLISH_REQUIRED",
                                       "概念生图需要英文画面描述，本次未提交到 RunningHub。"
                                       "请让设计助手改写为英文，或检查提示词翻译设置。")
                    nodes = build_preset_nodes(code, inputs, uploaded, prompt=translated)
                    binding["submitted_prompt"] = next(
                        (node["fieldValue"] for node in nodes if node["fieldName"] in ("text", "prompt")), None
                    )
                else:
                    resolved = {**inputs, **binding.get("fixed", {})}
                    for field, filename in uploaded.items():
                        resolved[field] = resolved[field + "_asset_id"] = filename
                    if "reference_image_asset_ids" in inputs:
                        ref_names = {asset_id: uploaded[role] for role, asset_id in _asset_refs(inputs).items()}
                        resolved["reference_image_asset_ids"] = [ref_names[i] for i in inputs["reference_image_asset_ids"]]
                    nodes = build_nodes(binding["field_mappings"], resolved)
                self._update(task_id, phase="submitting", progress=5, binding_json=_dump(binding))
                remote_id = await provider.submit(task["execution_mode"], binding["runninghub_id"], nodes)
                # No await between receiving the remote id and persisting it.
                self._update(task_id, remote_task_id=remote_id, phase="polling", progress=10)
            result = await self._poll(provider, task_id, remote_id)
            self._update(task_id, status="running", phase="downloading", progress=96,
                         cost_info_json=_dump(result.get("cost_info") or {}))
            urls = result.get("urls")
            if not urls:
                raise RunningHubError("RunningHub 已完成任务，但未返回可保存的图片。")
            targets = self._targets(task_id, len(urls))
            for url, target in zip(urls, targets):
                await provider.download(url, target)
            return targets

    async def _poll(self, provider, task_id, remote_id):
        failures = 0
        previous = None
        while True:
            try:
                result = await provider.query(remote_id)
            except RunningHubError:
                failures += 1
                if failures >= 4:
                    raise
                await asyncio.sleep(POLL_SECONDS * failures)
                continue
            failures = 0
            if result["status"] == "failed":
                raise RunningHubError(result.get("error_message") or "RunningHub 任务执行失败。")
            if result["status"] == "succeeded":
                return result
            progress = result.get("progress")
            status = result["status"]
            if status not in ("queued", "running"):
                raise RunningHubError("RunningHub 返回了无法识别的任务状态。")
            current = (status, progress)
            if current != previous:
                updates = {"status": status}
                if isinstance(progress, (int, float)):
                    updates["progress"] = max(10, min(95, int(progress)))
                self._update(task_id, **updates)
                previous = current
            await asyncio.sleep(POLL_SECONDS)

    def _publish(self, task, targets):
        # Validate every staged file before any output becomes visible through the API.
        assets = []
        for target in targets:
            with Image.open(target) as image:
                width, height = image.size
                mime = Image.MIME.get(image.format, "")
                if not mime.startswith("image/"):
                    raise ValueError("unsupported output format")
                extension = {"JPEG": "jpg", "TIFF": "tif"}.get(image.format, image.format.lower())
                image.verify()
            # verify() only checks metadata for some formats; force pixel decoding too.
            with Image.open(target) as image:
                image.load()
            path = target.with_suffix("." + extension)
            assets.append((new_id("asset"), path, width, height, mime))
        with self.db.write() as conn:
            stamp = now()
            if task["phase"] == "cli_choices":
                binding = json.loads(task["binding_json"])
                binding.pop("cli_choices", None)
                binding.pop("error_code", None)
                updated = conn.execute(
                    "UPDATE tasks SET binding_json=? WHERE id=? AND phase='cli_choices' AND status='failed'",
                    (_dump(binding), task["id"]),
                )
                if updated.rowcount != 1:
                    raise ApiError(409, "CLI_SELECTION_ENDED", "任务已处理或已移除，请刷新。")
            for target, (asset_id, path, width, height, mime) in zip(targets, assets):
                target.replace(path)
                conn.execute(
                    """INSERT INTO assets
                       (id, project_id, kind, file_path, width, height, mime_type, source_task_id,
                        parent_asset_id, is_adopted, created_at) VALUES (?, ?, 'output', ?, ?, ?, ?, ?, ?, 0, ?)""",
                    (asset_id, task["project_id"], str(path.relative_to(self.storage)), width, height, mime,
                     task["id"], task["parent_asset_id"], stamp),
                )
            ids = [asset[0] for asset in assets]
            conn.execute(
                "UPDATE projects SET cover_asset_id=COALESCE(cover_asset_id,?), updated_at=? WHERE id=?",
                (ids[0], stamp, task["project_id"]),
            )
            conn.execute(
                """UPDATE tasks SET status='succeeded', phase='done', progress=100,
                   output_asset_ids_json=?, error_message=NULL, updated_at=? WHERE id=?""",
                (_dump(ids), stamp, task["id"]),
            )
