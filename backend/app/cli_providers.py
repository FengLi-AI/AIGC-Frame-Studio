"""Local image CLI registrations and the model-router view of verified providers."""

from dataclasses import dataclass

from app.common import ApiError


@dataclass(frozen=True)
class Provider:
    name: str
    binary: str
    limit: int
    implemented: bool = True


PROVIDERS = {
    "codex": Provider("GPT 生图（本机 Codex）", "codex", 5),
    "antigravity": Provider("Gemini 生图（本机 Antigravity）", "agy", 4),
    "dreamina": Provider("即梦（本机 dreamina CLI）", "dreamina", 4, False),
    "kling": Provider("可灵（本机 kling CLI）", "kling", 4, False),
}
CLI_MODEL_IDS = frozenset("cli_" + key for key in PROVIDERS)


def initialize_cli(conn):
    conn.execute("""CREATE TABLE IF NOT EXISTS cli_providers (
        id TEXT PRIMARY KEY, enabled INTEGER, custom_binary_path TEXT NOT NULL DEFAULT '',
        detected INTEGER NOT NULL DEFAULT 0, resolved_path TEXT, logged_in INTEGER NOT NULL DEFAULT 0,
        checked INTEGER NOT NULL DEFAULT 0, status_message TEXT NOT NULL DEFAULT '', revision INTEGER NOT NULL DEFAULT 0
    )""")
    conn.executemany("INSERT OR IGNORE INTO cli_providers(id) VALUES (?)", [(key,) for key in PROVIDERS])


def cli_record(conn, provider_id):
    row = conn.execute("SELECT * FROM cli_providers WHERE id=?", (provider_id,)).fetchone()
    if row is None or provider_id not in PROVIDERS:
        raise ApiError(404, "CLI_PROVIDER_NOT_FOUND", "找不到这个本机 CLI 渠道。")
    return dict(row)


def public_provider(row):
    key = row["id"]
    spec = PROVIDERS[key]
    usable = bool(spec.implemented and row["detected"] and row["logged_in"])
    enabled = usable if row["enabled"] is None else bool(row["enabled"])
    return {
        "id": key, "name": spec.name, "model_id": "cli_" + key, "binary_name": spec.binary,
        "custom_binary_path": row["custom_binary_path"], "detected": bool(row["detected"]),
        "resolved_path": row["resolved_path"], "logged_in": bool(row["logged_in"]),
        "account_label": (("ChatGPT 订阅账号已登录" if key == "codex" else "Google / Antigravity 账号已登录")
                          if row["logged_in"] else None),
        "supports_reference_image": True, "max_reference_images": spec.limit, "enabled": enabled,
        "implementation_status": "ready" if spec.implemented else "adapter_ready",
        "status_message": row["status_message"] or "等待检测本机 CLI。",
    }


def _model(row):
    entry = public_provider(row)
    return {
        "id": entry["model_id"], "name": entry["name"], "model_name": entry["binary_name"], "provider_type": "local_cli",
        "base_url": "", "api_key": "", "enabled": entry["enabled"], "is_configured": True,
        "supports_reference_image": True, "max_reference_images": entry["max_reference_images"],
    }


def list_cli_models(conn):
    # GET /models reads only the last completed probes. Never launch external processes here.
    return [_model(row) for row in conn.execute("SELECT * FROM cli_providers ORDER BY rowid")
            if PROVIDERS[row["id"]].implemented and row["detected"] and row["logged_in"] and row["enabled"] != 0]


def require_cli_endpoint(conn, model_id):
    row = cli_record(conn, model_id.removeprefix("cli_"))
    if not PROVIDERS[row["id"]].implemented:
        raise ApiError(400, "CLI_NOT_SUPPORTED", "该渠道已预留，尚未接入本机生图命令。")
    if row["enabled"] == 0:
        raise ApiError(400, "MODEL_DISABLED", "本机生图渠道已停用。")
    if not row["detected"] or not row["resolved_path"]:
        raise ApiError(400, "CLI_NOT_FOUND", "请在设置页检测本机 CLI 可执行文件。")
    if not row["logged_in"]:
        raise ApiError(400, "CLI_NOT_LOGGED_IN", "请在本机官方 CLI 完成登录，再重新检测。")
    return {**_model(row), "provider_id": row["id"], "resolved_path": row["resolved_path"]}
