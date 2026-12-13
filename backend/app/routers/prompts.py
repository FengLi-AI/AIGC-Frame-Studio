from time import monotonic
from typing import Annotated, Literal

from fastapi import APIRouter, Depends, Request
from pydantic import BaseModel, Field, StringConstraints, field_validator
from starlette.concurrency import run_in_threadpool

from app.actor import require_admin
from app.common import ApiError, now, ok
from app.config import public_settings
from app.model_endpoints import EndpointUpdate, endpoint_configured, url_origin
from app.models import Identifier, StrictModel
from app.responses import Success
from app.template_data import recommend_template
from app.services.llm_client import LLMClient
from app.services.prompt_optimizer import (
    DEFAULT_SYSTEM_PROMPT, DEFAULT_TEMPERATURE, llm_config, local_optimization,
    optimizer_brief, optimizer_config, read_images, resolve_direction, resolve_references,
)

router = APIRouter(tags=["通用模型与提示词优化"])
Provider = Literal["openai_chat", "gemini_native"]
Direction = Literal["spatial", "graphic", "auto"]
Engine = Literal["commercial_zh", "comfy_en", "auto"]
PromptText = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1)]


class LlmUpdate(StrictModel):
    provider_type: Provider | None = None
    base_url: str | None = Field(default=None, max_length=2048)
    api_key: str | None = Field(default=None, max_length=4096)
    model_name: Identifier | None = None
    supports_vision: bool | None = None
    timeout_seconds: int | None = Field(default=None, ge=1, le=600)

    @field_validator("base_url")
    @classmethod
    def validate_base_url(cls, value):
        return EndpointUpdate.validate_base_url(value)

    @field_validator("api_key")
    @classmethod
    def validate_api_key(cls, value):
        return EndpointUpdate.validate_key(value)


class LlmPublic(BaseModel):
    provider_type: Provider
    base_url: str
    api_key: str
    model_name: str
    supports_vision: bool
    timeout_seconds: int
    is_configured: bool


class LlmTest(BaseModel):
    connected: bool
    model_name: str
    latency_ms: int


class OptimizerUpdate(StrictModel):
    system_prompt: PromptText | None = None
    temperature: float | None = Field(default=None, ge=0, le=2, allow_inf_nan=False)
    reset_default: bool = False


class OptimizerPublic(BaseModel):
    system_prompt: str
    default_system_prompt: str
    temperature: float
    updated_at: str


class OptimizeRequest(StrictModel):
    prompt: str
    direction: Direction = "auto"
    target_engine: Engine = "auto"
    reference_asset_ids: list[Identifier] = Field(default_factory=list)
    override_system_prompt: PromptText | None = None

    @field_validator("prompt")
    @classmethod
    def nonblank_original(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("请提供需要优化的提示词。")
        # The creation page restores this exact string when the designer undoes the optimization.
        return value


class OptimizeResult(BaseModel):
    original_prompt: str
    optimized_prompt: str
    used_model: str
    applied_direction: Literal["spatial", "graphic"]


class RecommendationRequest(StrictModel):
    prompt: str
    has_reference_images: bool = False


class TemplateRecommendation(BaseModel):
    template_id: str | None


@router.post("/prompts/recommend-template", response_model=Success[TemplateRecommendation])
def recommend(body: RecommendationRequest):
    return ok({"template_id": recommend_template(body.prompt, body.has_reference_images)})


def public_llm(config: dict):
    return {**public_settings(config), "is_configured": endpoint_configured(config)}


@router.get("/llm/config", response_model=Success[LlmPublic])
def get_llm_config(request: Request):
    with request.app.state.db.read() as conn:
        return ok(public_llm(llm_config(conn)))


@router.put("/llm/config", response_model=Success[LlmPublic], dependencies=[Depends(require_admin)])
def save_llm_config(body: LlmUpdate, request: Request):
    with request.app.state.db.write() as conn:
        current = llm_config(conn)
        changes = body.model_dump(exclude_none=True)
        key = changes.get("api_key", "")
        if key and "****" in key and key != public_llm(current)["api_key"]:
            raise ApiError(422, "LLM_INVALID_MASKED_KEY", "脱敏密钥已过期，请刷新页面或重新输入密钥。")
        if not key or key == public_llm(current)["api_key"]:
            changes.pop("api_key", None)
        if "base_url" in changes and current["api_key"] and "api_key" not in changes:
            if url_origin(changes["base_url"]) != url_origin(current["base_url"]):
                raise ApiError(422, "LLM_KEY_REQUIRED_FOR_ORIGIN", "更换模型站点时，请输入该站点的 API Key。")
        config = {**current, **changes}
        conn.execute("""UPDATE llm_config SET provider_type=:provider_type, base_url=:base_url, api_key=:api_key,
                        model_name=:model_name, supports_vision=:supports_vision, timeout_seconds=:timeout_seconds
                        WHERE id=1""", config)
    return ok(public_llm(config))


@router.post("/llm/test", response_model=Success[LlmTest], dependencies=[Depends(require_admin)])
async def test_llm(request: Request):
    with request.app.state.db.read() as conn:
        config = llm_config(conn)
    begin = monotonic()
    await LLMClient(config).complete("只回复 OK。", "OK?")
    return ok({"connected": True, "model_name": config["model_name"], "latency_ms": round((monotonic() - begin) * 1000)})


@router.get("/prompt-optimizer/config", response_model=Success[OptimizerPublic])
def get_optimizer_config(request: Request):
    with request.app.state.db.read() as conn:
        return ok(optimizer_config(conn))


@router.put("/prompt-optimizer/config", response_model=Success[OptimizerPublic], dependencies=[Depends(require_admin)])
def save_optimizer_config(body: OptimizerUpdate, request: Request):
    with request.app.state.db.write() as conn:
        current = optimizer_config(conn)
        if body.reset_default:
            system, temperature = DEFAULT_SYSTEM_PROMPT, DEFAULT_TEMPERATURE
        else:
            system = body.system_prompt or current["system_prompt"]
            temperature = current["temperature"] if body.temperature is None else body.temperature
        conn.execute("UPDATE prompt_optimizer_config SET system_prompt=?, temperature=?, updated_at=? WHERE id=1",
                     (system, temperature, now()))
        result = optimizer_config(conn)
    return ok(result)


@router.post("/prompts/optimize", response_model=Success[OptimizeResult])
async def optimize(body: OptimizeRequest, request: Request):
    if body.override_system_prompt is not None:
        require_admin(request)
    direction = resolve_direction(body.prompt, body.direction)
    with request.app.state.db.read() as conn:
        config = llm_config(conn)
        settings = optimizer_config(conn)
        files = resolve_references(conn, request.app.state.storage, body.reference_asset_ids)
    if not endpoint_configured(config):
        used_model = "local_rule_fallback"
        result = local_optimization(body.prompt, direction, body.target_engine, bool(files))
    else:
        if files and not config["supports_vision"]:
            raise ApiError(422, "LLM_VISION_UNSUPPORTED", "当前渠道不支持参考图，请切换视觉模型或移除参考图。")
        images = await run_in_threadpool(read_images, files) if files else ()
        used_model = config["model_name"]
        result = await LLMClient(config).complete(
            body.override_system_prompt or settings["system_prompt"],
            optimizer_brief(body.prompt, direction, body.target_engine),
            images=images, temperature=settings["temperature"],
        )
    return ok({"original_prompt": body.prompt, "optimized_prompt": result, "used_model": used_model,
               "applied_direction": direction})
