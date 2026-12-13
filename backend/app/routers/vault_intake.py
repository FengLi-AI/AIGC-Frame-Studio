from typing import Annotated, Literal

from fastapi import APIRouter, File, Request, UploadFile
from pydantic import StringConstraints, model_validator

from app.actor import get_actor
from app.common import ok, run_file_operation
from app.models import Identifier, StrictModel
from app.responses import Success
from app.services.vault_intake import existing_submission, save_submission, snapshot_source
from app.vault_store import VaultItem


router = APIRouter(tags=["资产库"])


class Submission(StrictModel):
    asset_id: Identifier
    submission_type: Literal["asset", "template"] = "asset"
    preset_name: Annotated[str, StringConstraints(strip_whitespace=True, max_length=60)] | None = None

    @model_validator(mode="after")
    def require_template_name(self):
        if self.submission_type == "template" and not self.preset_name:
            raise ValueError("请填写 1 至 60 字的风格模板名称。")
        return self


@router.post("/vault/submissions", response_model=Success[VaultItem])
async def submit_asset(body: Submission, request: Request):
    state = request.app.state
    name = get_actor(request).name
    with state.db.write() as conn:
        existing = existing_submission(conn, body.asset_id, body.submission_type, body.preset_name)
    if existing:
        return ok(existing)
    recipe, files = await run_file_operation(snapshot_source, state.db, state.storage, body.asset_id)
    return ok(await save_submission(state.db, state.storage, recipe, files, body.submission_type, body.preset_name, name))


@router.post("/vault/uploads", response_model=Success[VaultItem])
async def upload_reference(request: Request, file: Annotated[UploadFile, File()]):
    state = request.app.state
    recipe = {"source_type": "local_upload", "source_asset_id": None, "source_project_id": None,
              "template_id": None, "model_id": None, "engine_label": "本地参考图", "prompt": None,
              "params": {}, "refs": [], "workflow_eligible": False}
    return ok(await save_submission(state.db, state.storage, recipe, [file.file], "asset", None, get_actor(request).name))
