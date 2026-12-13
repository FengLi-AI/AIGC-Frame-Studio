"""Lightweight identity supplied by the local UI, scoped to one API request."""

from dataclasses import dataclass
from typing import Annotated, Literal
from urllib.parse import unquote_to_bytes

from fastapi import Header, Request

from app.common import ApiError


@dataclass(frozen=True)
class Actor:
    name: str
    role: Literal["member", "director", "admin"]


def resolve_actor(
    request: Request,
    x_actor_name: Annotated[str | None, Header(description="操作人姓名，可使用 UTF-8 URL 编码")] = None,
    x_actor_role: Annotated[str | None, Header(description="member、director 或 admin")] = None,
):
    role = "admin" if x_actor_role is None else x_actor_role.strip()
    if role == "designer":
        role = "member"
    if len(request.headers.getlist("x-actor-role")) > 1 or role not in ("member", "director", "admin"):
        raise ApiError(403, "FORBIDDEN_ROLE", "无法识别操作人角色，请重新选择身份。")
    # ASGI exposes header bytes as Latin-1. Recover UTF-8 for plain names as
    # well as names encoded by the frontend using encodeURIComponent.
    try:
        raw_name = (x_actor_name or "").encode("latin-1")
        name = unquote_to_bytes(raw_name).decode("utf-8").strip()
    except UnicodeError:
        raise ApiError(422, "INVALID_REQUEST", "操作人姓名应使用 UTF-8 或其 URL 编码。") from None
    if len(name) > 256 or any(ord(c) < 32 or ord(c) == 127 for c in name):
        raise ApiError(422, "INVALID_REQUEST", "操作人姓名包含无效字符或长度过长。")
    request.state.actor = Actor(name=name or "张伟", role=role)


def get_actor(request: Request) -> Actor:
    return request.state.actor


def require_admin(request: Request):
    if get_actor(request).role != "admin":
        raise ApiError(403, "FORBIDDEN_ROLE", "此操作需要系统管理员权限。")


def require_director(request: Request):
    if get_actor(request).role not in ("director", "admin"):
        raise ApiError(403, "FORBIDDEN_ROLE", "此操作需要设计总监或系统管理员权限。")
