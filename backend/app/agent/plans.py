"""Keep Dify's plan suggestions separate from the authority to enqueue a task."""
import json
import re
from typing import Literal

from pydantic import Field, ValidationError, model_validator

from app.agent.files import asset_for, canvas_index
from app.agent.schema import dump
from app.cli_providers import list_cli_models
from app.common import ApiError, new_id, require_canvas_project
from app.model_endpoints import endpoint_configured
from app.models import Identifier, StrictModel
from app.services.prompt_translation import HAN, has_english_description
from app.services.runninghub_presets import DEFAULT_WORKFLOWS, WF1_SIZES, WORKFLOW_IDS
from app.services.task_manager import read_task

FENCE = chr(96) * 3
CARD = re.compile(FENCE + r"\s*plan_card\b(.*?)(?:" + FENCE + r"|\Z)", re.I | re.S)
THOUGHT = re.compile(r"<think\b[^>]*>.*?(?:</think>|\Z)|<!--dify-deepseek-reasoning-->", re.S | re.I)
GLYPH_LAYOUT = re.compile(
    r"\b(?:form(?:s|ed|ing)?|spell(?:s|ed|ing)?|shaped? (?:of|like|as)|arranged (?:into|as)|resembl\w+)"
    r"\b[^.;!?\n]{0,64}\b(?:chinese (?:characters?|glyphs?|ideograms?|words?)|hanzi|kanji|cjk glyphs?)\b",
    re.I,
)
BUILTIN_HINTS = {
    "concept_generate": "用于海报底图和概念图。purpose 用中文一句话交代具体主体、位置、留白和需后期完成的部分。"
                        "prompt 只用英文，先写主体和场景，再写构图、光色与材质。"
                        "海报底图把排版区写成具体的干净背景，限定主体占位。"
                        "若创意涉及文字拼形或标志，prompt 只描述未拼合的独立素材，完全省略字形要求，"
                        "在 purpose 写明由设计师后期拼合什么字或标志。"
                        "无参考图时画幅仅支持 1:1、3:4、9:16、16:10。",
    "graphic_asset_icon": "用于单个图标和透明 PNG 素材。每次一张，aspect_ratio 必须为 1:1，主体居中，无场景或文字。",
}


def catalog(conn, settings):
    """Expose only routable names and capabilities. No bindings, paths, endpoints or keys."""
    mock = settings["mock_mode"]
    if mock:
        models = [{"id": "frame_preview", "name": "Frame 本机模拟预览", "provider_type": "mock",
                   "supports_reference_image": True}]
    else:
        endpoints = conn.execute("SELECT * FROM model_endpoints ORDER BY rowid").fetchall()
        channels = [row for row in endpoints if row["enabled"] and endpoint_configured(row)]
        taken = {row["id"] for row in endpoints}
        channels += [row for row in list_cli_models(conn) if row["id"] not in taken]
        models = [dict(id=row["id"], name=row["name"][:120], provider_type=row["provider_type"],
                       supports_reference_image=bool(row["supports_reference_image"])) for row in channels[:24]]
    templates = []
    builtin_wf1 = False
    for row in conn.execute("SELECT * FROM templates WHERE archived=0 AND id!='free_create' ORDER BY rowid"):
        mode = row["execution_mode"]
        # Custom graphs may require masks, seeds or fields absent from a plan card.
        if row["workflow_config_json"]:
            continue
        if not mock:
            if mode.startswith("runninghub_"):
                if not row["runninghub_id"] or not settings["api_key"]:
                    continue
            elif mode not in ("model_api", "local_cli") or row["runninghub_id"] not in {m["id"] for m in models}:
                continue
        if not row["builtin_routing"] and not row["runninghub_id"]:
            continue
        fields = json.loads(row["ui_schema_json"])["fields"]
        hint = BUILTIN_HINTS.get(row["id"], "") if row["builtin_routing"] else ""
        if row["id"] == "concept_generate" and row["builtin_routing"] and mode == "runninghub_workflow":
            builtin_wf1 = True
        templates.append(dict(id=row["id"], name=row["name"][:120], description=(hint + row["description"])[:240],
                              category=row["category"], supports_reference_image=any(f["type"] == "image" for f in fields)))
        if len(templates) == 24:
            break
    return {"model": models, "template": templates, "builtin_wf1": builtin_wf1}


def wf1_issue(prompt):
    if HAN.search(prompt) or not has_english_description(prompt):
        return "模型需要纯英文的场景描述，中文只放在卡片标题和用途里。"
    if GLYPH_LAYOUT.search(prompt):
        return "画面指令仍在要求模型拼字。生成可分离、互不遮挡的原始物件，设计师自行组合字形。"
    return None


def _item_issue(item):
    if item["template_id"] == "concept_generate" and not item["reference_node_ids"]:
        return wf1_issue(item["prompt"])
    return None


def revision_request(plan, routes):
    """One text-only revision for a conflicting built-in concept draft, never an image retry."""
    if not plan or not routes["builtin_wf1"]:
        return None
    issues = [f"{item['id']}。{issue}" for item in plan["items"] if (issue := _item_issue(item))]
    if not issues:
        return None
    return ("请修订上一份出图计划的以下各组。" + " ".join(issues) +
            "保留各项原主体、画幅、构图、颜色、数量、渠道和顺序。只改有问题组的 purpose 和 prompt。"
            "中文 purpose 交代可见主体、具体位置和后期排版。"
            "英文 prompt 只写能画出来的素材和背景，省去一切文字、字符、笔画、拼形和排版说明，"
            "包括负面指令里的这些词。返回完整出图计划。")


def merge_revision(original, revised):
    """Only accept repaired artwork descriptions. Keep all unrelated items verbatim."""
    if not revised or len(original["items"]) != len(revised["items"]):
        return None
    fixed = ("id", "route_type", "template_id", "model_id", "aspect_ratio", "batch_size", "reference_node_ids", "enabled")
    items = []
    for old, new in zip(original["items"], revised["items"], strict=True):
        if any(old[k] != new[k] for k in fixed):
            return None
        if _item_issue(old):
            if _item_issue(new):
                return None
            items.append(dict(old, purpose=new["purpose"], prompt=new["prompt"]))
        else:
            items.append(old)
    return dict(original, items=items)


class Item(StrictModel):
    id: Identifier
    title: Identifier
    purpose: str = Field(max_length=1024)
    route_type: Literal["model", "template"]
    template_id: Identifier | None = None
    model_id: Identifier | None = None
    route_reason: str = Field(max_length=1024)
    prompt: str = Field(min_length=1, max_length=4000)
    aspect_ratio: str = Field(pattern=r"^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$")
    batch_size: int = Field(ge=1, le=4, strict=True)
    reference_node_ids: list[Identifier] = Field(default_factory=list, max_length=3)
    enabled: bool = Field(True, strict=True)

    @model_validator(mode="after")
    def valid(self):
        if bool(self.template_id) != (self.route_type == "template") or bool(self.model_id) != (self.route_type == "model"):
            raise ValueError("Invalid route")
        a, b = map(int, self.aspect_ratio.split(":"))
        if not 0.1 <= a / b <= 10 or not self.prompt.strip() or len(set(self.reference_node_ids)) != len(self.reference_node_ids):
            raise ValueError("Invalid item")
        if not re.fullmatch(r"[\w.-]{1,64}", self.id):
            raise ValueError("Invalid item id")
        return self


class Draft(StrictModel):
    plan_id: Identifier
    plan_title: Identifier
    summary: str = Field(max_length=1500)
    status: Literal["draft"]
    executed_task_ids: list[str] = Field(default_factory=list, max_length=0)
    items: list[Item] = Field(min_length=1, max_length=24)


class Confirm(StrictModel):
    client_request_id: str = Field(min_length=1, max_length=128, pattern=r"^[\w.-]+$")
    items: list[Item] = Field(min_length=1, max_length=24)
    confirm_workflow: Literal["WF1", "WF2"] | None = None


def trial_workflow(state, conn, pid, items):
    """A local test host can grant one single-output, text-only trial per project.

    Neither a model response nor an HTTP request can grant this permission.
    The normal launcher and the preview workspace never set it.
    """
    code = getattr(state, "agent_workflow_trials", {}).get(pid)
    if code not in {"WF1", "WF2"} or len(items) != 1:
        return None
    item = items[0]
    if (item["route_type"] != "template" or DEFAULT_WORKFLOWS.get(item["template_id"]) != code
            or item["reference_node_ids"] or item["batch_size"] != 1 or not item["enabled"]
            or not WORKFLOW_IDS[code].isdigit() or state.settings.get()["mock_mode"]):
        return None
    if code == "WF1" and (item["aspect_ratio"] not in WF1_SIZES or wf1_issue(item["prompt"])):
        return None
    if code == "WF2" and item["aspect_ratio"] != "1:1":
        return None
    template = conn.execute("SELECT * FROM templates WHERE id=? AND archived=0", (item["template_id"],)).fetchone()
    if (not template or not template["builtin_routing"] or template["workflow_config_json"]
            or template["execution_mode"] != "runninghub_workflow" or template["runninghub_id"] != WORKFLOW_IDS[code]):
        return None
    if conn.execute("SELECT 1 FROM tasks WHERE project_id=? AND execution_mode!='mock'", (pid,)).fetchone():
        return None
    return code


def requested_quantity(query):
    """Only override an explicit, unambiguous order for one output type."""
    if len(re.findall(r"[\d一二两三四五六七八九十几多]\s*张", query)) != 1 or re.search(
            r"各|每|分别|至少|至多|最多|不少于|不超过|以[内上下]|备选|[组套]", query):
        return None
    count = re.search(r"(?:^|生成|出图|绘制|做|出|画|要|给我|共|只|来|制作|改成|张数为)\s*"
                      r"(?:一共|总共|仅|只)?\s*([1234一二两三四])\s*张(?!\s*(?:参考|原|例|示意样)图)", query)
    if not count:
        return None
    return int({"一": 1, "二": 2, "两": 2, "三": 3, "四": 4}.get(count[1], count[1]))


def normalize_query(query):
    """Make shared negation explicit for the Chatflow's action router."""
    action = r"(?:联网|上网|搜索|调研|生图|出图|画图|生成图片)"
    pattern = (r"((?:不要|不用|无需|别|不必|不需要|禁止|不)(?:再|去)?" + action + r")"
               r"\s*(?:或是|或者|以及|或|和|、|及|/|也)\s*(" + action + r")")
    return re.sub(pattern, r"\1，也不要\2", query)


def prepare_query(query, refs):
    # Preserve the original final question and its punctuation for Chatflow routing.
    query = normalize_query(query)
    notes = []
    # Normalise only explicit singular requests missed by the Chatflow router.
    visual = r"(?:图标|小图|贴纸|插画|海报|底图|头像|图案|icon)"
    draw = re.match(r"^(?:请|麻烦)?(?:帮我|给我|帮忙)?画(?:一?个|张)[^，。！？\n]{0,24}" + visual, query, re.I)
    single = (re.search(visual, query, re.I)
              and re.search(r"(?:^|[，,。！!\s])(?:就|只)?出(?:一|1)?张(?:就好|即可|就行|吧)?[。！!\s]*$", query))
    if ((draw or single)
            and not re.search(r"[?？]|吗|怎么|如何|教程|步骤|思路|建议|描述|提示词|文案|不[要用]|先不|不必|无需|禁止|别(?:画|出|生图)|[几多两二三四2-9]张|\d{2,}张", query)):
        notes.append("请给出图计划，单张，等待确认。")
    if refs:
        notes.append("图号按本轮新附件顺序。以本轮原图为准，勿套用之前图片的文字、位置或颜色。")
        if any(ref.get("prompt") for ref in refs):
            notes.append("各图的 prompt 仅记录该图原设计目标，不能据此认定已画出。"
                         "若要验图，按本轮要求逐图核对实际主体、构图和留白，指出关键偏差。")
        for ref in refs:
            for mark in ref["markers"]:
                x, y = mark["x"], mark["y"]
                area = (("左上", "上方", "右上"), ("左侧", "中央", "右侧"), ("左下", "下方", "右下"))
                pos = area[min(int(3*y), 2)][min(int(3*x), 2)]
                notes.append(f"图{ref['image_index']}的标记{mark['index']}位于{pos}（距左{x:.0%}、距顶{y:.0%}），"
                             "局部修改时按本轮该点的实际内容描述目标。")
    count = requested_quantity(query)
    if count and not re.search(r"不要|不必|不出图|先不|不需要|不生图|不用|别出图", query):
        notes.append(f"如需计划，总量限定为{count}幅，不另加其他版本。")
    return ("".join(notes) + "\n" if notes else "") + query


def split_answer(raw, routes, refs, query=""):
    clean = THOUGHT.sub("", raw).strip()
    if re.search(r"</?think\b", clean, re.I):
        raise ApiError(502, "DIFY_INCOMPLETE", "设计助手未能分离正文，请重试。")
    cards = CARD.findall(clean)
    if not cards:
        if not clean:
            raise ApiError(502, "DIFY_EMPTY", "设计助手未返回正文，请重试。")
        return clean, None
    normalized = normalize_query(query)
    negative = r"(?:不用|不要|别|不必|无需|禁止|不需要|不)(?:再|先|去|实际|直接)?(?:出图|生图|画图|生成图片)"
    explicit_plan = r"(?:只要|要|列|给|做|出).{0,4}(?:出图|生图)(?:执行|任务)?(?:计划|清单|卡片)"
    if re.search(negative, normalized) and not re.search(explicit_plan, re.sub(negative, "", normalized)):
        return "已按要求跳过出图，本轮没有提交任务。", None
    try:
        if len(cards) != 1 or not CARD.search(clean).group().endswith(FENCE):
            raise ValueError
        draft = Draft.model_validate_json(cards[0])
        count = requested_quantity(query)
        if count and sum(it.batch_size for it in draft.items) != count:
            draft.items = draft.items[:count]
            for i, item in enumerate(draft.items):
                item.batch_size = count - len(draft.items) + 1 if i == 0 else 1
        known = {r["node_id"] for r in refs}
        if len({it.id for it in draft.items}) != len(draft.items):
            raise ValueError
        labels = {}
        corrected = False
        for item in draft.items:
            if not set(item.reference_node_ids).issubset(known):
                raise ValueError
            options = {r["id"]: r for r in routes[item.route_type]}
            dest = options.get(item.model_id or item.template_id)
            # A marked edit involving just one source cannot silently lose that image.
            if (len(draft.items) == len(refs) == 1 and refs[0].get("markers")
                    and not item.reference_node_ids and item.template_id != "graphic_asset_icon"):
                item.reference_node_ids = [refs[0]["node_id"]]
            if item.template_id in {"white_model_render", "image_refine_inpaint"} and not item.reference_node_ids:
                return "改图需要底图。请在画布点选要修改的图片，再生成计划。", None
            if (item.template_id == "graphic_asset_icon" and item.aspect_ratio != "1:1"
                    and not re.search(r"\d+\s*[:：xX×/]\s*\d+|横[屏版向]|竖[屏版向]|宽高比|画幅|长方形", query)
                    and not re.search(r"\d+\s*[:：]\s*\d+", item.prompt)):
                item.aspect_ratio = "1:1"
                item.route_reason = "透明素材工作流使用 1:1 方形画幅。" + item.route_reason[:990]
            concept_ratios = (WF1_SIZES if routes["builtin_wf1"] and not item.reference_node_ids
                              else {"16:9", "1:1", "3:4", "9:16", "16:10"})
            incompatible_ratio = ((item.template_id == "graphic_asset_icon" and item.aspect_ratio != "1:1")
                                  or (item.template_id == "concept_generate"
                                      and item.aspect_ratio not in concept_ratios))
            if not dest or incompatible_ratio:
                # Only a draft can fall back. The UI must show the substitute by name.
                dest = next((m for m in routes["model"] if m["id"] == "frame_preview"), None)
                if dest:
                    item.route_type, item.template_id, item.model_id = "model", None, dest["id"]
                elif not incompatible_ratio:
                    dest = next((t for t in routes["template"] if t["id"] == "concept_generate"), None)
                    if dest:
                        item.route_type, item.template_id, item.model_id = "template", dest["id"], None
                else:
                    dest = None
                if not dest:
                    raise ValueError
                item.route_reason = f"原建议渠道不适用，已切换为{dest['name']}，请核对。"
                corrected = True
            if item.reference_node_ids and not dest["supports_reference_image"]:
                raise ValueError
            labels[item.id] = dest["name"]
        total = sum(i.batch_size for i in draft.items)
        draft.summary = f"共 {len(draft.items)} 组、{total} 张。请核对画幅、参考图和渠道，确认后再执行。"
        text = f"**{draft.plan_title}**\n\n{draft.summary}"
        plan = draft.model_dump()
        plan.update(plan_id=new_id("plan"), channel_names=labels,
                    reference_assets={r["node_id"]: r["asset_id"] for r in refs})
        if corrected:
            text += "\n\n原建议渠道不适用，已替换，请重新核对。"
        return text, plan
    except (ValueError, ValidationError, RecursionError):
        return "这次出图草案未通过渠道、张数或参考图校验。没有提交任务，请核对需求后重试。", None


def receipt(conn, plan):
    tasks = [read_task(conn, key) for key in plan["executed_task_ids"]]
    return {"plan_id": plan["plan_id"], "status": "executed",
            "tasks": [{"item_id": item["id"], "group_label": item["title"], "task": task}
                      for item, task in zip(plan["items"], tasks, strict=True)]}


def execute(state, pid, plan_id, body):
    """Commit the plan and its tasks atomically. No provider calls here."""
    with state.db.write() as conn:
        require_canvas_project(conn, pid)
        row = conn.execute("SELECT * FROM agent_messages WHERE project_id=? AND plan_id=?", (pid, plan_id)).fetchone()
        if not row:
            raise ApiError(404, "PLAN_NOT_FOUND", "当前画布找不到该计划。")
        plan = json.loads(row["plan_card_json"])
        old = conn.execute("SELECT plan_id FROM agent_executions WHERE project_id=? AND client_request_id=?",
                           (pid, body.client_request_id)).fetchone()
        if old and old["plan_id"] != plan_id:
            raise ApiError(409, "REQUEST_ID_CONFLICT", "请求编号已被其他计划使用。")
        if plan["status"] == "executed":
            return receipt(conn, plan)
        expected = {"execution_mode": "mock", "target_id": None}
        workflow = plan.get("trial_workflow")
        if not state.settings.get()["mock_mode"]:
            if (not workflow or workflow != body.confirm_workflow
                    or trial_workflow(state, conn, pid, plan["items"]) != workflow
                    or [i.model_dump() for i in body.items] != plan["items"]):
                raise ApiError(409, "AGENT_PREVIEW_ONLY", "该计划没有有效的单张实测授权，未提交真实生图任务。")
            expected = {"execution_mode": "runninghub_workflow", "target_id": WORKFLOW_IDS[workflow]}
        elif workflow or body.confirm_workflow:
            raise ApiError(409, "GENERATION_ROUTE_CHANGED", "生图模式已变化，请重新核对计划。")
        items = [item for item in body.items if item.enabled]
        if not items or len({item.id for item in items}) != len(items):
            raise ApiError(422, "INVALID_PLAN_ITEMS", "请勾选至少一组，且不要重复选择。")
        saved = {item["id"]: item for item in plan["items"]}
        # References are stored on the original user message. A plan is attached
        # to the assistant message only. Match the exact project AND turn.
        source = conn.execute("""SELECT references_json FROM agent_messages
                              WHERE project_id=? AND client_request_id=? AND role='user'""",
                              (pid, row["client_request_id"])).fetchone()
        refs = {ref["node_id"]: ref["asset_id"] for ref in json.loads(source[0])} if source else {}
        nodes = canvas_index(conn, pid)
        routes = catalog(conn, state.settings.get())
        tasks = []
        for item in items:
            original = saved.get(item.id)
            if not original or any(original[k] != v for k, v in item.model_dump().items()
                                   if k not in {"enabled", "aspect_ratio", "batch_size", "prompt"}):
                raise ApiError(409, "PLAN_CHANGED", "计划的渠道或引用已变化，请生成一份新草案。")
            if (item.model_id or item.template_id) not in {r["id"] for r in routes[item.route_type]}:
                raise ApiError(409, "PLAN_ROUTE_CHANGED", "计划渠道已不可用，请重新确认。")
            images = []
            for nid in item.reference_node_ids:
                if nid not in refs:
                    raise ApiError(409, "INVALID_CANVAS_REFERENCE", "计划中的参考图已失效。")
                _, asset = asset_for(conn, pid, nodes, nid, refs[nid])
                images.append(asset["id"])
            inputs = {"prompt": item.prompt.strip(), "aspect_ratio": item.aspect_ratio, "batch_size": item.batch_size}
            if images:
                inputs["reference_image_asset_ids"] = images
            cid = body.client_request_id + "_" + item.id
            if conn.execute("SELECT 1 FROM tasks WHERE client_request_id=?", (cid,)).fetchone():
                raise ApiError(409, "REQUEST_ID_CONFLICT", "任务请求号已使用，请重新确认。")
            tasks.append(state.manager.enqueue(conn, {
                "client_request_id": cid, "project_id": pid, "template_id": item.template_id or "free_create",
                "model_id": None, "source_node_id": next(iter(item.reference_node_ids), None),
                "parent_asset_id": next(iter(images), None), "inputs": inputs,
                "expected_route": expected,
            }))
        plan.update(items=[i.model_dump() for i in items], status="executed", executed_task_ids=[t["id"] for t in tasks],
                    summary=f"已提交 RunningHub {workflow} 单张实测。" if workflow else
                            f"已提交 {len(items)} 组，共 {sum(i.batch_size for i in items)} 张模拟预览。")
        conn.execute("INSERT INTO agent_executions(project_id,client_request_id,plan_id) VALUES(?,?,?)",
                     (pid, body.client_request_id, plan_id))
        conn.execute("UPDATE agent_messages SET plan_card_json=? WHERE id=?", (dump(plan), row["id"]))
        result = receipt(conn, plan)
    state.manager.schedule(tasks)
    return result
