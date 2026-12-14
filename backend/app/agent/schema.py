"""Frame's local transcript is authoritative for the canvas and for plan execution."""
import json
from hashlib import sha256

from pydantic import Field, model_validator

from app.common import ApiError, new_id, now
from app.models import Identifier, StrictModel

SCHEMA = """
CREATE TABLE IF NOT EXISTS agent_sessions (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    scope TEXT NOT NULL, dify_conversation_id TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS agent_files (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    filename TEXT NOT NULL, kind TEXT NOT NULL, mime_type TEXT NOT NULL,
    size_bytes INTEGER NOT NULL, file_path TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_files_project ON agent_files(project_id);
CREATE TABLE IF NOT EXISTS agent_messages (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    client_request_id TEXT NOT NULL, request_hash TEXT NOT NULL,
    role TEXT NOT NULL CHECK(role IN ('user','assistant')), content TEXT NOT NULL,
    attachments_json TEXT NOT NULL DEFAULT '[]', references_json TEXT NOT NULL DEFAULT '[]',
    plan_id TEXT UNIQUE, plan_card_json TEXT, created_at TEXT NOT NULL,
    UNIQUE(project_id, client_request_id, role)
);
CREATE INDEX IF NOT EXISTS agent_messages_project ON agent_messages(project_id, created_at);
CREATE TABLE IF NOT EXISTS agent_executions (
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    client_request_id TEXT NOT NULL, plan_id TEXT NOT NULL UNIQUE REFERENCES agent_messages(plan_id) ON DELETE CASCADE,
    PRIMARY KEY(project_id, client_request_id)
);
"""


class Marker(StrictModel):
    index: int = Field(ge=1, le=99, strict=True)
    x: float = Field(ge=0, le=1, allow_inf_nan=False)
    y: float = Field(ge=0, le=1, allow_inf_nan=False)
    label: str = Field("", max_length=96)


class Reference(StrictModel):
    node_id: Identifier
    asset_id: Identifier
    markers: list[Marker] = Field(default_factory=list, max_length=6)


class Chat(StrictModel):
    client_request_id: Identifier = Field(default_factory=lambda: new_id("turn"))
    message: str = Field(default="", max_length=12000)
    attachment_ids: list[Identifier] = Field(default_factory=list, max_length=3)
    referenced_node_ids: list[Identifier] = Field(default_factory=list, max_length=3)
    references: list[Reference] = Field(default_factory=list, max_length=3)

    @model_validator(mode="after")
    def check(self):
        if self.references:
            ids = [r.node_id for r in self.references]
            if self.referenced_node_ids and ids != self.referenced_node_ids:
                raise ValueError("引用顺序不一致")
            self.referenced_node_ids = ids
        ids = self.referenced_node_ids + self.attachment_ids
        markers = [m.index for ref in self.references for m in ref.markers]
        if len(markers) != len(set(markers)) or len(ids) != len(set(ids)) or len(ids) > 3:
            raise ValueError("请减少或去除重复的引用")
        self.message = self.message.strip()
        if not self.message and not ids:
            raise ValueError("请输入内容")
        return self

    def fingerprint(self):
        return sha256(self.model_dump_json().encode()).hexdigest()


def dump(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def message_row(row):
    refs = json.loads(row["references_json"])
    return dict(id=row["id"], role=row["role"], content=row["content"], created_at=row["created_at"],
                client_request_id=row["client_request_id"], attachments=json.loads(row["attachments_json"]),
                referenced_node_ids=[ref["node_id"] for ref in refs], references=refs,
                plan_card=json.loads(row["plan_card_json"]) if row["plan_card_json"] else None)


def lookup(conn, pid, body, scope):
    session = conn.execute("SELECT * FROM agent_sessions WHERE project_id=? AND scope=?", (pid, scope)).fetchone()
    previous = conn.execute("""SELECT * FROM agent_messages
        WHERE project_id=? AND client_request_id=? AND role='assistant'""", (pid, body.client_request_id)).fetchone()
    if previous and previous["request_hash"] != body.fingerprint():
        raise ApiError(409, "CHAT_REQUEST_CONFLICT", "此消息编号已用于其他内容，请重新发送。")
    return session["dify_conversation_id"] if session else "", message_row(previous) if previous else None


def save_turn(conn, pid, body, refs, attachments, scope, conversation, answer, plan):
    mid = new_id("msg")
    for role in ("user", "assistant"):
        user = role == "user"
        conn.execute("""INSERT INTO agent_messages (id,project_id,client_request_id,request_hash,role,content,
                     attachments_json,references_json,plan_id,plan_card_json,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)""",
                     (new_id("msg") if user else mid, pid, body.client_request_id, body.fingerprint(), role,
                      body.message if user else answer, dump(attachments if user else []), dump(refs if user else []),
                      plan["plan_id"] if plan and not user else None, dump(plan) if plan and not user else None, now()))
    conn.execute("""INSERT INTO agent_sessions(project_id,scope,dify_conversation_id,updated_at) VALUES(?,?,?,?)
                 ON CONFLICT(project_id) DO UPDATE SET scope=excluded.scope,
                 dify_conversation_id=excluded.dify_conversation_id, updated_at=excluded.updated_at""",
                 (pid, scope, conversation, now()))
    return mid
