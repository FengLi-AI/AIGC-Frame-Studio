"""Validate administrator-defined image workflows before publishing or queueing."""

import base64
import binascii
import io
import ipaddress
import json
import math
import os
import re
from decimal import Decimal
from typing import Any, Literal
from urllib.parse import urlsplit

from PIL import Image, UnidentifiedImageError
from pydantic import Field, StrictBool, StrictFloat, StrictInt, StrictStr

from app.common import ApiError
from app.models import Identifier, NodeField, StrictModel


class Parameter(NodeField):
    key: Identifier
    label: str = Field(min_length=1, max_length=60)
    type: Literal["text", "textarea", "number", "slider", "select", "toggle", "image", "mask"]
    required: bool = False
    visible: bool = True
    default: StrictBool | StrictInt | StrictFloat | StrictStr | None = None
    options: list[str] | None = Field(default=None, max_length=128)
    option_labels: dict[str, str] | None = Field(default=None, max_length=128)
    min: float | None = None
    max: float | None = None
    step: float | None = None


class WorkflowSpec(StrictModel):
    name: str = Field(min_length=1, max_length=48)
    category: Literal["spatial", "graphic", "refine"]
    description: str = Field(default="", max_length=260)
    cover_url: str = Field(default="", max_length=200_000)
    execution_mode: Literal["runninghub_workflow", "runninghub_webapp", "comfyui", "preserve"]
    target: str = Field(default="", max_length=256)
    fields: list[Parameter] = Field(default_factory=list, max_length=64)
    graph: dict[str, Any] = Field(default_factory=dict, max_length=2000)
    output_node: str = Field(default="", max_length=128)
    revision: int = Field(default=0, ge=0)


def invalid(message):
    raise ApiError(422, "INVALID_WORKFLOW", message)


def validate_cover(url):
    if not url or re.fullmatch(r"/(?:templates|studio|hub)/[A-Za-z0-9_-]+\.(?:jpg|png|webp)", url):
        return
    if url.startswith("data:image/jpeg;base64,"):
        try:
            data = base64.b64decode(url.split(",", 1)[1], validate=True)
            with Image.open(io.BytesIO(data)) as image:
                if image.format == "JPEG" and max(image.size) <= 1280:
                    image.verify()
                    return
        except (OSError, ValueError, binascii.Error, UnidentifiedImageError, Image.DecompressionBombError):
            pass
    invalid("封面格式无效，请重新选择本地图片。")


def comfy_url(value: str):
    """No arbitrary server-side destinations. Extra team origins are operator-configured."""
    value = value.strip().rstrip("/")
    try:
        parsed = urlsplit(value)
        host, port = parsed.hostname, parsed.port
    except ValueError:
        invalid("ComfyUI 服务地址无效。")
    if (not host or parsed.scheme not in ("http", "https") or parsed.username is not None
            or parsed.password is not None or parsed.query or parsed.fragment or port == 0
            or any(ch.isspace() or ord(ch) < 32 for ch in value) or "\\" in value
            or not re.fullmatch(r"(/[A-Za-z0-9_-]+)*", parsed.path)):
        invalid("请填写 ComfyUI 服务根地址，不能包含密钥、账号、查询参数或 API 路径。")
    allowed = {u.strip().rstrip("/") for u in os.getenv("AIGC_COMFYUI_SERVERS", "").split(",")}
    try:
        loopback = ipaddress.ip_address(host).is_loopback
    except ValueError:
        loopback = host == "localhost"
    if not loopback and value not in allowed:
        invalid("团队服务需先将根地址加入后端环境变量 AIGC_COMFYUI_SERVERS，再重启本地服务。")
    return value


_NODE = re.compile(r"[a-zA-Z0-9_:.~-]{1,128}")
_RESERVED = {"__proto__", "prototype", "constructor", "toString", "valueOf", "hasOwnProperty"}
_SECRET = re.compile(r"(?:api[_ -]?key|secret|access[_ -]?token|password|authorization|bearer |sk-[a-z0-9_-]{14,})", re.I)
_IMAGE = {"mask", "image"}


def _safe_tree(value):
    if isinstance(value, dict):
        return all(key not in _RESERVED and not _SECRET.search(key) and _safe_tree(v) for key, v in value.items())
    if isinstance(value, list):
        return all(_safe_tree(item) for item in value)
    if isinstance(value, str):
        return not _SECRET.search(value)
    if isinstance(value, float):
        return math.isfinite(value)
    return True


def validate_graph(graph, output):
    if not graph or "nodes" in graph or "links" in graph:
        invalid("请从 ComfyUI 导出 API 格式的工作流，普通画布 JSON 无法直接运行。")
    try:
        if len(json.dumps(graph, ensure_ascii=False, allow_nan=False).encode()) > 2_000_000:
            invalid("工作流文件超过 2 MB，请移除无关节点。")
        if not _safe_tree(graph):
            invalid("节点中疑似含密钥或私密字段，请先从工作流中移除。")
    except (RecursionError, ValueError, OverflowError):
        invalid("工作流结构或数值无效，请重新导出。")
    for nid, node in graph.items():
        if (not _NODE.fullmatch(nid) or not isinstance(node, dict)
                or not isinstance(node.get("class_type"), str) or not node["class_type"].strip()
                or not isinstance(node.get("inputs"), dict)):
            invalid("每个 API 节点都需要节点编号、class_type 和 inputs。")
        for value in node["inputs"].values():
            if isinstance(value, list) and len(value) == 2 and isinstance(value[0], str) and type(value[1]) is int:
                if value[0] not in graph or value[1] < 0:
                    invalid(f"节点 {nid} 的连线指向不存在的输出。")
    if output and output not in graph:
        invalid("指定的收图节点不在导入的工作流中。")


def _check_value(field, value):
    """Check actual JSON types too. A string/boolean must never become a sampler number."""
    kind, title = field["type"], field["label"]
    if kind in ("number", "slider"):
        if type(value) not in (int, float) or abs(value) > 9_007_199_254_740_991 or not math.isfinite(value):
            invalid(f"「{title}」需要有效数值。")
        low, high, step = (field.get(key) for key in ("min", "max", "step"))
        if (low is not None and value < low) or (high is not None and value > high):
            invalid(f"「{title}」超出允许范围。")
        if step:
            # Allow the small rounding errors from browser range inputs.
            quotient = (Decimal(str(value)) - Decimal(str(low or 0))) / Decimal(str(step))
            if abs(quotient - round(quotient)) > Decimal("0.000001"):
                invalid(f"「{title}」应符合步长 {step:g}。")
        if float(value).is_integer():
            value = int(value)
    elif kind == "toggle":
        if type(value) is not bool:
            invalid(f"「{title}」请选择开启或关闭。")
    elif not isinstance(value, str) or len(value) > 16000:
        invalid(f"「{title}」需要不超过 16000 字的文本。")
    elif kind == "select" and value not in field["options"]:
        invalid(f"请重新选择「{title}」。")
    elif kind in _IMAGE and (not value.strip() or len(value) > 256):
        invalid(f"请为「{title}」选择有效图片。")
    return value


def validate_spec(spec):
    spec.name = spec.name.strip()
    spec.target = spec.target.strip()
    spec.description = spec.description.strip()
    if not spec.name:
        invalid("请填写工作流名称。")
    validate_cover(spec.cover_url)
    if spec.execution_mode == "preserve":
        if spec.fields or spec.graph or spec.target or spec.output_node:
            invalid("保留原绑定时不能改变节点。")
        return
    if spec.execution_mode == "comfyui":
        spec.target = comfy_url(spec.target)
        validate_graph(spec.graph, spec.output_node)
    elif not re.fullmatch(r"[a-zA-Z0-9_-]{1,128}", spec.target) or spec.target.startswith("YOUR_"):
        invalid("请填写有效的 RunningHub 工作流或应用 ID，不要填写链接或密钥。")
    elif spec.graph or spec.output_node:
        invalid("RunningHub 只需节点映射，无需上传整张工作流。")
    if not spec.fields or not any(f.visible for f in spec.fields):
        invalid("请至少开放一项可填写的输入。")
    keys, targets = set(), set()
    for f in spec.fields:
        f.label = f.label.strip()
        if not f.label or not re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,63}", f.key) or f.key in _RESERVED | {
                "mode", "input_image_asset_id", "reference_image_asset_ids", "base_image", "mask_image",
                "reference_image", "style_image"}:
            invalid("请填写参数名，字段标识须以字母开头且不能使用系统保留字。")
        if (not _NODE.fullmatch(f.nodeId) or f.nodeId in _RESERVED or f.fieldName in _RESERVED
                or _SECRET.search(f.fieldName) or _SECRET.search(f.key)
                or isinstance(f.default, str) and _SECRET.search(f.default)):
            invalid(f"「{f.label}」节点输入无效或包含敏感字段。")
        if f.key in keys or (f.nodeId, f.fieldName) in targets:
            invalid(f"「{f.label}」字段标识或节点映射重复。")
        keys.add(f.key)
        targets.add((f.nodeId, f.fieldName))
        if spec.graph:
            inputs = spec.graph.get(f.nodeId, {}).get("inputs", {})
            if f.fieldName not in inputs or isinstance(inputs[f.fieldName], (dict, list)):
                invalid(f"找不到「{f.label}」对应的可编辑节点输入，不能覆盖连线。")
            original = inputs[f.fieldName]
            if (type(original) is bool and f.type != "toggle" or
                    type(original) in (float, int) and f.type not in ("slider", "number") or
                    type(original) is str and f.type in ("number", "slider", "toggle")):
                invalid(f"「{f.label}」控件与节点输入类型不符。")
        if (f.type in _IMAGE) != f.key.endswith("_asset_id") or (f.type == "mask") != (f.key == "mask_image_asset_id"):
            invalid(f"「{f.label}」请使用对应的图片字段标识。")
        if f.type in _IMAGE and (not f.visible or f.default is not None):
            invalid("图片必须由当前项目提供，无法固定本机文件。")
        if f.key == "prompt" and f.type not in ("text", "textarea"):
            invalid("主提示词必须是文本。")
        if f.key == "aspect_ratio" and f.type != "select":
            invalid("画幅比例应使用选项。")
        if f.key == "batch_size" and (f.type != "number" or f.min != 1 or f.max != 4 or f.step != 1):
            invalid("张数必须是 1 到 4 之间的整数。")
        if f.type == "select":
            if f.option_labels and any(len(text) > 80 for text in f.option_labels.values()):
                invalid("选项名称过长。")
            if (not f.options or len(set(f.options)) != len(f.options)
                    or any(not x.strip() or len(x) > 256 for x in f.options)):
                invalid(f"请填写「{f.label}」的可选值，每项不能重复或为空。")
        if f.type in ("number", "slider"):
            if any(v is not None and (not math.isfinite(v) or abs(v) > 9_007_199_254_740_991)
                   for v in (f.min, f.max, f.step)) or (f.step is not None and f.step < 1e-10):
                invalid(f"「{f.label}」步长或范围无效。")
            if f.type == "slider" and (f.min is None or f.max is None or not f.step):
                invalid(f"请设置「{f.label}」的范围及步长。")
            if f.min is not None and f.max is not None and f.min >= f.max:
                invalid(f"「{f.label}」最大值必须大于最小值。")
        if (not f.visible or f.type in ("toggle", "slider", "select")) and f.default is None:
            invalid(f"请设置「{f.label}」的默认值。")
        if f.default is not None:
            _check_value(f.model_dump(), f.default)
    if "mask_image_asset_id" in keys and "base_image_asset_id" not in keys:
        invalid("涂抹遮罩需要先指定一张底图。")


def workflow_binding(row, inputs, live):
    """Sanitize against the published schema, not the list sent by a browser."""
    spec = json.loads(row["workflow_config_json"])
    allowed = {f["key"] for f in spec["fields"] if f["visible"]}
    if inputs.keys() - allowed:
        invalid("工作流已调整，提交中包含未开放的参数，请刷新后确认。")
    values, fixed, mappings = {}, {}, {}
    for f in spec["fields"]:
        key = f["key"]
        value = inputs.get(key, f.get("default"))
        if value is None or (isinstance(value, str) and not value.strip() and f["visible"]):
            if f["required"] or not f["visible"]:
                invalid(f"请填写或上传「{f['label']}」。")
            continue
        (values if f["visible"] else fixed)[key] = _check_value(f, value)
        mappings[key] = {"nodeId": f["nodeId"], "fieldName": f["fieldName"]}
    binding = {"workflow_name": row["name"], "effective_inputs": values, "field_mappings": mappings}
    if live:
        binding["fixed"] = fixed
        if spec["execution_mode"] == "comfyui":
            binding.update(graph=spec["graph"], output_node=spec["output_node"], comfy_url=comfy_url(spec["target"]))
        else:
            binding["runninghub_id"] = spec["target"]
    return binding
