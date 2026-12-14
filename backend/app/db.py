import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from app.agent.schema import SCHEMA as AGENT_SCHEMA
from app.cli_providers import initialize_cli
from app.common import CREATION_STREAM_ID, now
from app.starter import install_examples
from app.template_data import TEMPLATES
from app.model_endpoints import PRESETS
from app.services.prompt_optimizer import initialize_llm
from app.services.runninghub_presets import DEFAULT_WORKFLOWS, WORKFLOW_IDS
from app.vault_store import VAULT_SCHEMA, migrate_vault_sources


SCHEMA = """
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    kind TEXT NOT NULL DEFAULT 'canvas' CHECK(kind IN ('canvas','creation_stream')),
    cover_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS templates (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, category TEXT NOT NULL, description TEXT NOT NULL,
    execution_mode TEXT NOT NULL DEFAULT 'mock', runninghub_id TEXT,
    field_mappings_json TEXT NOT NULL DEFAULT '{}', ui_schema_json TEXT NOT NULL,
    builtin_routing INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS model_endpoints (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, provider_type TEXT NOT NULL
        CHECK(provider_type IN ('openai_images','openai_chat_image','gemini_native')),
    base_url TEXT NOT NULL DEFAULT '', api_key TEXT NOT NULL DEFAULT '', model_name TEXT NOT NULL DEFAULT '',
    supports_reference_image INTEGER NOT NULL DEFAULT 0, enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS tasks (
    id TEXT PRIMARY KEY, client_request_id TEXT NOT NULL UNIQUE,
    project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    template_id TEXT NOT NULL REFERENCES templates(id), source_node_id TEXT,
    parent_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL,
    params_json TEXT NOT NULL, execution_mode TEXT NOT NULL, binding_json TEXT NOT NULL,
    phase TEXT NOT NULL, provider_base_url TEXT, model_id TEXT,
    status TEXT NOT NULL CHECK(status IN ('queued','running','succeeded','failed')),
    progress INTEGER NOT NULL DEFAULT 0, remote_task_id TEXT, error_message TEXT,
    cost_info_json TEXT NOT NULL DEFAULT '{}', output_asset_ids_json TEXT NOT NULL DEFAULT '[]',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_by_project ON tasks(project_id, created_at);
CREATE TABLE IF NOT EXISTS assets (
    id TEXT PRIMARY KEY, project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    kind TEXT NOT NULL CHECK(kind IN ('upload','mask','output')),
    file_path TEXT NOT NULL UNIQUE, width INTEGER NOT NULL, height INTEGER NOT NULL, mime_type TEXT NOT NULL,
    source_task_id TEXT REFERENCES tasks(id) ON DELETE CASCADE,
    parent_asset_id TEXT REFERENCES assets(id) ON DELETE SET NULL, is_adopted INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS assets_by_project ON assets(project_id, created_at);
CREATE TABLE IF NOT EXISTS canvas_states (
    project_id TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE, revision INTEGER NOT NULL,
    viewport_json TEXT NOT NULL, nodes_json TEXT NOT NULL, edges_json TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS pending_file_deletes (file_path TEXT PRIMARY KEY);
"""


def initialize_projects(conn: sqlite3.Connection):
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(projects)")}
    if "kind" not in columns:
        conn.execute("""ALTER TABLE projects ADD COLUMN kind TEXT NOT NULL DEFAULT 'canvas'
                        CHECK(kind IN ('canvas','creation_stream'))""")
    # Older clients always created proj_<uuid> projects. No history is
    # reassigned: the global stream starts empty on upgrade.
    timestamp = now()
    conn.execute(
        """INSERT INTO projects (id, kind, name, description, created_at, updated_at)
           VALUES (?, 'creation_stream', '创作流', '', ?, ?) ON CONFLICT(id) DO NOTHING""",
        (CREATION_STREAM_ID, timestamp, timestamp),
    )
    row = conn.execute("SELECT kind FROM projects WHERE id=?", (CREATION_STREAM_ID,)).fetchone()
    if row["kind"] != "creation_stream":
        raise RuntimeError("已有画布项目占用系统保留 ID creation_stream，请先迁移该项目。")


def initialize_templates(conn: sqlite3.Connection):
    columns = {row["name"] for row in conn.execute("PRAGMA table_info(templates)")}
    for name, declaration in (
        ("workflow_config_json", "TEXT"),
        ("cover_url", "TEXT NOT NULL DEFAULT ''"),
        ("archived", "INTEGER NOT NULL DEFAULT 0"),
        ("revision", "INTEGER NOT NULL DEFAULT 1"),
    ):
        if name not in columns:
            conn.execute(f"ALTER TABLE templates ADD COLUMN {name} {declaration}")
    if "builtin_routing" not in columns:
        # v1.1 had no ownership flag. Only the four untouched, unbound
        # defaults should acquire built-in routes; existing bindings win.
        conn.execute("ALTER TABLE templates ADD COLUMN builtin_routing INTEGER NOT NULL DEFAULT 1")
        conn.execute("UPDATE templates SET builtin_routing=0")
        for row in conn.execute(
            """SELECT id, field_mappings_json FROM templates
               WHERE execution_mode='mock' AND COALESCE(TRIM(runninghub_id),'')=''"""
        ).fetchall():
            if row["id"] in DEFAULT_WORKFLOWS and json.loads(row["field_mappings_json"]) == {}:
                conn.execute("UPDATE templates SET builtin_routing=1 WHERE id=?", (row["id"],))
    for key, name, category, description, fields in TEMPLATES:
        primary = WORKFLOW_IDS[DEFAULT_WORKFLOWS[key]]
        conn.execute(
            """INSERT INTO templates (id, name, category, description, ui_schema_json,
                       execution_mode, runninghub_id, builtin_routing)
               VALUES (?, ?, ?, ?, ?, 'runninghub_workflow', ?, 1)
               ON CONFLICT(id) DO UPDATE SET description=CASE WHEN templates.revision=1
                   THEN excluded.description ELSE templates.description END,
                   execution_mode=excluded.execution_mode, runninghub_id=excluded.runninghub_id,
                   ui_schema_json=excluded.ui_schema_json
               WHERE templates.builtin_routing=1""",
            (key, name, category, description, json.dumps({"fields": fields}, ensure_ascii=False), primary),
        )
    # Tasks reference templates via a foreign key. Free creation needs a
    # stable target without becoming a fifth card in the v1 template gallery.
    conn.execute(
        """INSERT INTO templates (id, name, category, description, ui_schema_json, builtin_routing)
           VALUES ('free_create', '自由创作', 'graphic', '', ?, 0)
           ON CONFLICT(id) DO NOTHING""",
        (json.dumps({"fields": [{"key": "prompt", "type": "textarea", "label": "画面描述", "required": True}]},
                    ensure_ascii=False),),
    )


class Database:
    def __init__(self, path: Path):
        self.path = path

    def connect(self):
        conn = sqlite3.connect(self.path, timeout=10, isolation_level=None)
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys=ON")
        return conn

    @contextmanager
    def read(self):
        conn = self.connect()
        try:
            conn.execute("BEGIN")
            yield conn
        finally:
            conn.close()

    @contextmanager
    def write(self):
        conn = self.connect()
        try:
            conn.execute("BEGIN IMMEDIATE")
            yield conn
            conn.commit()
        except BaseException:
            conn.rollback()
            raise
        finally:
            conn.close()

    def initialize(self):
        # New DB/WAL files may hold API keys. Restrict v1.0 databases before
        # migrating them; SQLite inherits the database mode for new sidecars.
        fd = os.open(self.path, os.O_RDWR | os.O_CREAT, 0o600)
        try:
            if os.name == "posix":
                os.fchmod(fd, 0o600)
                for suffix in ("-wal", "-shm", "-journal"):
                    try:
                        self.path.with_name(self.path.name + suffix).chmod(0o600)
                    except FileNotFoundError:
                        pass
        finally:
            os.close(fd)
        conn = self.connect()
        try:
            conn.execute("PRAGMA journal_mode=WAL")
            conn.executescript("BEGIN;\n" + SCHEMA + VAULT_SCHEMA + AGENT_SCHEMA + "\nCOMMIT;")
        finally:
            conn.close()
        with self.write() as db:
            migrate_vault_sources(db)
            columns = {row["name"] for row in db.execute("PRAGMA table_info(tasks)")}
            if "model_id" not in columns:
                db.execute("ALTER TABLE tasks ADD COLUMN model_id TEXT")
            db.executemany(
                """INSERT INTO model_endpoints
                   (id, name, provider_type, base_url, model_name, supports_reference_image)
                   VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING""",
                PRESETS,
            )
            # The reserved stream survives even if every board and library entry is deleted.
            empty = not db.execute('SELECT 1 FROM projects LIMIT 1').fetchone() and not db.execute(
                'SELECT 1 FROM vault_items LIMIT 1'
            ).fetchone()
            initialize_projects(db)
            initialize_templates(db)
            initialize_cli(db)
            initialize_llm(db)
            if empty and os.getenv('AIGC_SEED_EXAMPLES', '1') != '0':
                install_examples(db, self.path.parent)
