import json

from fastapi import APIRouter, Depends, Request

from app.actor import require_director, require_admin
from app.cli_providers import CLI_MODEL_IDS
from app.common import ApiError, new_id, ok
from app.workflow_specs import WorkflowSpec, validate_spec
from app.models import TemplateBinding
from app.responses import Success, Template
from app.services.runninghub_presets import DEFAULT_WORKFLOWS, WORKFLOW_IDS
from app.template_data import LEGACY_TEMPLATES, TEMPLATES, TEMPLATE_WORKFLOWS


router = APIRouter(tags=["模板"])


def template_dict(row):
    result = dict(row)
    # The full graph, endpoint and fixed values are exclusive to the admin editor.
    result["custom_form"] = bool(result.pop("workflow_config_json"))
    result.pop("archived")
    result["field_mappings"] = json.loads(result.pop("field_mappings_json"))
    result["ui_schema"] = json.loads(result.pop("ui_schema_json"))
    result["is_bound"] = bool(result["runninghub_id"]) or result["execution_mode"] == "comfyui"
    result["model_id"] = result["runninghub_id"] if result["execution_mode"] in ("model_api", "local_cli") else None
    result["builtin_routing"] = bool(result["builtin_routing"])
    result["workflow_ids"] = {
        code: WORKFLOW_IDS[code] for code in TEMPLATE_WORKFLOWS.get(result["id"], ())
    } if result["builtin_routing"] else {}
    return result


@router.get("/templates", response_model=Success[list[Template]])
def list_templates(request: Request):
    with request.app.state.db.read() as db:
        rows = db.execute("SELECT * FROM templates WHERE id != 'free_create' AND archived=0 ORDER BY rowid").fetchall()
    return ok([template_dict(row) for row in rows])


@router.put("/templates/{template_id}/binding", response_model=Success[Template], dependencies=[Depends(require_director)])
def bind_template(template_id: str, binding: TemplateBinding, request: Request):
    fields = binding.model_dump()["field_mappings"]
    with request.app.state.db.write() as db:
        previous = db.execute("SELECT * FROM templates WHERE id=?", (template_id,)).fetchone()
        if previous is None or previous["archived"] or template_id == "free_create":
            raise ApiError(404, "TEMPLATE_NOT_FOUND", "找不到这个模板。")
        if previous["workflow_config_json"]:
            raise ApiError(409, "WORKFLOW_MANAGED", "此工作流的参数由管理员在节点编辑器中维护。")
        if binding.execution_mode == "local_cli" and binding.runninghub_id not in CLI_MODEL_IDS:
            raise ApiError(422, "UNKNOWN_MODEL_BINDING", "找不到要绑定的本机 CLI 渠道。")
        if binding.execution_mode == "model_api" and db.execute(
            "SELECT 1 FROM model_endpoints WHERE id=?", (binding.runninghub_id,)
        ).fetchone() is None:
            raise ApiError(422, "UNKNOWN_MODEL_BINDING", "找不到要绑定的模型渠道，请先在设置中添加。")
        primary_code = DEFAULT_WORKFLOWS.get(template_id)
        builtin = bool(primary_code and binding.execution_mode == "runninghub_workflow"
                       and binding.runninghub_id == WORKFLOW_IDS[primary_code] and not fields)
        schema = previous["ui_schema_json"]
        description = previous["description"]
        if builtin != bool(previous["builtin_routing"]):
            # Third-party channels use the v1.1 generic form. Restoring the
            # primary workflow with an empty mapping re-enables its branch UI.
            catalog = TEMPLATES if builtin else LEGACY_TEMPLATES
            for key, _, _, text, controls in catalog:
                if key == template_id:
                    description = text
                    schema = json.dumps({"fields": controls}, ensure_ascii=False)
                    break
        db.execute(
            """UPDATE templates SET revision=revision+1, execution_mode=?, runninghub_id=?, field_mappings_json=?,
                   builtin_routing=?, ui_schema_json=?, description=? WHERE id=?""",
            (binding.execution_mode, binding.runninghub_id, json.dumps(fields, ensure_ascii=False),
             builtin, schema, description, template_id),
        )
        row = db.execute("SELECT * FROM templates WHERE id=?", (template_id,)).fetchone()
    return ok(template_dict(row))


def _workflow_admin(request: Request):
    # Existing v1 CLI clients omit identity. New publishing operations require an explicit role.
    require_admin(request)
    if "x-actor-role" not in request.headers:
        raise ApiError(403, "FORBIDDEN_ROLE", "请切换到系统管理员后管理工作流。")


ADMIN = [Depends(_workflow_admin)]


def _find(db, key, *, archived=False):
    row = db.execute("SELECT * FROM templates WHERE id=? AND id!='free_create'", (key,)).fetchone()
    if not row or (row["archived"] and not archived):
        raise ApiError(404, "TEMPLATE_NOT_FOUND", "工作流已删除或不存在，请刷新。")
    return row


def _check_version(previous, revision):
    if previous and previous["revision"] != revision:
        raise ApiError(409, "WORKFLOW_CONFLICT", "这条工作流刚被修改，请刷新并核对最新配置。")


def _save(db, body, key=None):
    previous = _find(db, key) if key else None
    _check_version(previous, body.revision)
    validate_spec(body)
    if db.execute(
        "SELECT 1 FROM templates WHERE id<>? AND archived=0 AND lower(name)=lower(?)",
        (key or "", body.name),
    ).fetchone():
        raise ApiError(409, "WORKFLOW_NAME_IN_USE", "同名工作流已存在，请换一个名称。")
    if body.execution_mode == "preserve":
        if previous is None or previous["workflow_config_json"]:
            raise ApiError(422, "INVALID_WORKFLOW", "此工作流需要指定节点配置。")
        db.execute(
            """UPDATE templates SET name=?, category=?, description=?, cover_url=?, revision=revision+1
               WHERE id=?""",
            (body.name, body.category, body.description, body.cover_url, key),
        )
    else:
        key = key or new_id("flow")
        fields, mappings = [], {}
        for field in body.fields:
            if not field.visible:
                continue
            fields.append(field.model_dump(exclude={"nodeId", "fieldName", "visible"}, exclude_none=True))
            mappings[field.key] = {"nodeId": field.nodeId, "fieldName": field.fieldName}
        db.execute(
            """INSERT INTO templates
               (id, name, category, description, cover_url, execution_mode, runninghub_id,
                builtin_routing, field_mappings_json, ui_schema_json, workflow_config_json)
               VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
               ON CONFLICT(id) DO UPDATE SET
                name=excluded.name, category=excluded.category, description=excluded.description,
                cover_url=excluded.cover_url, execution_mode=excluded.execution_mode, builtin_routing=0,
                runninghub_id=excluded.runninghub_id, field_mappings_json=excluded.field_mappings_json,
                ui_schema_json=excluded.ui_schema_json, workflow_config_json=excluded.workflow_config_json,
                revision=templates.revision+1""",
            (key, body.name, body.category, body.description, body.cover_url, body.execution_mode,
             body.target if body.execution_mode.startswith("runninghub_") else None,
             json.dumps(mappings, ensure_ascii=False), json.dumps({"fields": fields}, ensure_ascii=False),
             body.model_dump_json(exclude={"name", "category", "description", "cover_url", "revision"},
                                  exclude_none=True)),
        )
    return template_dict(_find(db, key))


@router.post("/templates", response_model=Success[Template], dependencies=ADMIN)
def create_workflow(body: WorkflowSpec, request: Request):
    with request.app.state.db.write() as db:
        return ok(_save(db, body))


@router.get("/templates/{template_id}/definition", response_model=Success[WorkflowSpec], dependencies=ADMIN)
def workflow_definition(template_id: str, request: Request):
    with request.app.state.db.read() as db:
        row = _find(db, template_id)
        spec = json.loads(row["workflow_config_json"]) if row["workflow_config_json"] else {"execution_mode": "preserve"}
        return ok({**spec, **{k: row[k] for k in ("name", "description", "category", "cover_url", "revision")}})


@router.put("/templates/{template_id}", response_model=Success[Template], dependencies=ADMIN)
def update_workflow(template_id: str, body: WorkflowSpec, request: Request):
    with request.app.state.db.write() as db:
        return ok(_save(db, body, template_id))


@router.delete("/templates/{template_id}", response_model=Success[dict[str, str]], dependencies=ADMIN)
def delete_workflow(template_id: str, revision: int, request: Request):
    # Retain the key for historical tasks and references. No private graph is
    # needed for those tasks, which already contain a snapshot of their inputs.
    with request.app.state.db.write() as db:
        _check_version(_find(db, template_id), revision)
        db.execute(
            """UPDATE templates SET archived=1, revision=revision+1, workflow_config_json=NULL,
               runninghub_id=NULL, builtin_routing=0, field_mappings_json='{}', cover_url=''
               WHERE id=?""", (template_id,)
        )
    return ok({"id": template_id})


@router.post("/templates/{template_id}/restore", response_model=Success[Template], dependencies=ADMIN)
def restore_default(template_id: str, request: Request, revision: int = 0):
    default = next((row for row in TEMPLATES if row[0] == template_id), None)
    if not default:
        raise ApiError(404, "TEMPLATE_NOT_FOUND", "只有系统内置工作流可恢复默认配置。")
    key, name, category, description, fields = default
    with request.app.state.db.write() as db:
        row = _find(db, key, archived=True)
        if not row["archived"]:
            _check_version(row, revision)
        db.execute(
            """UPDATE templates SET name=?, category=?, description=?, cover_url='', archived=0,
               execution_mode='runninghub_workflow', runninghub_id=?, builtin_routing=1,
               field_mappings_json='{}', ui_schema_json=?, workflow_config_json=NULL, revision=revision+1
               WHERE id=?""",
            (name, category, description, WORKFLOW_IDS[DEFAULT_WORKFLOWS[key]],
             json.dumps({"fields": fields}, ensure_ascii=False), key),
        )
        return ok(template_dict(_find(db, key)))
