from typing import Any

from fastapi import APIRouter, Request, Response
from app.services.cli_choices import read_choice
from pydantic import Field

from ..cli_providers import CLI_MODEL_IDS
from ..common import CREATION_STREAM_ID, ok
from ..models import ExecutionMode, Identifier, StrictModel
from ..services.task_manager import existing_task_for_request, list_project_tasks, read_task
from app.responses import Success, Task
from .cli_providers import ensure_cli_probed


router = APIRouter(tags=["生成任务"])


class ExpectedRoute(StrictModel):
    """The cost hint that the user saw. Never used to choose a provider."""
    execution_mode: ExecutionMode
    target_id: Identifier | None = None
    revision: int | None = Field(default=None, ge=1)


class TaskCreate(StrictModel):
    client_request_id: Identifier
    project_id: Identifier
    template_id: Identifier
    model_id: Identifier | None = None
    source_node_id: Identifier | None = None
    parent_asset_id: Identifier | None = None
    inputs: dict[str, Any] = Field(default_factory=dict)
    expected_route: ExpectedRoute | None = None


@router.post("/tasks", response_model=Success[Task])
async def create_task(body: TaskCreate, request: Request):
    state = request.app.state
    if not state.settings.get()["mock_mode"] and (body.model_id is None or body.model_id in CLI_MODEL_IDS):
        # Headless clients may submit before ever opening the model selector.
        # Do not start any external probes for retries or traditional workflows.
        with state.db.read() as conn:
            existing = existing_task_for_request(conn, body.client_request_id, body.project_id)
            if existing is not None:
                return ok(existing)
            if body.model_id:
                needs_probe = conn.execute("SELECT 1 FROM model_endpoints WHERE id=?", (body.model_id,)).fetchone() is None
            else:
                needs_probe = (body.template_id == "free_create" or conn.execute(
                    "SELECT 1 FROM templates WHERE id=? AND execution_mode='local_cli'", (body.template_id,)
                ).fetchone() is not None)
        if needs_probe:
            await ensure_cli_probed(request)
    return ok(state.manager.submit(body.model_dump()))


@router.get("/tasks/{task_id}", response_model=Success[Task])
def get_task(task_id: str, request: Request):
    with request.app.state.db.read() as connection:
        return ok(read_task(connection, task_id))


class LocalChoice(StrictModel):
    project_id: Identifier
    index: int = Field(ge=0, le=3, strict=True)


@router.get("/tasks/{task_id}/candidates/{index}", response_class=Response)
def preview_choice(task_id: str, index: int, project_id: str, request: Request):
    state = request.app.state
    _, data, mime = read_choice(state.db, state.storage, task_id, project_id, index)
    return Response(content=data, media_type=mime,
                    headers={"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"})


@router.post("/tasks/{task_id}/choose", response_model=Success[Task])
async def confirm_choice(task_id: str, body: LocalChoice, request: Request):
    return ok(await request.app.state.manager.choose_local_result(task_id, body.project_id, body.index))


@router.get("/projects/{project_id}/tasks", response_model=Success[list[Task]])
def project_tasks(project_id: str, request: Request):
    with request.app.state.db.read() as connection:
        return ok(list_project_tasks(connection, project_id))


@router.get("/creation/tasks", response_model=Success[list[Task]])
def creation_tasks(request: Request):
    with request.app.state.db.read() as connection:
        return ok(list_project_tasks(connection, CREATION_STREAM_ID))
