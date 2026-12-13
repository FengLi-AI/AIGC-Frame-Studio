"""Install the curated, offline gallery and editable boards on first launch only."""

import hashlib
import json
import re
from datetime import datetime, timedelta, timezone
from pathlib import Path
from tempfile import NamedTemporaryFile

CATALOG = Path(__file__).resolve().parents[1] / "starter"


def _json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


def _media(storage, folder, stem, image):
    """Each mutable asset gets its own copy. Never link back to the shipped media."""
    name = image["image"]
    if not re.fullmatch(r"[a-f0-9]{24}\.(png|jpg)", name) or not re.fullmatch(r"[a-z0-9_]+", stem):
        raise ValueError("示例文件名无效")
    content = (CATALOG / "images" / name).read_bytes()
    if hashlib.sha256(content).hexdigest()[:24] != Path(name).stem:
        raise ValueError(f"示例图片损坏，请重新下载 {name}")
    target = storage / folder / (stem + Path(name).suffix)
    if target.is_symlink() or not target.resolve().is_relative_to(storage.resolve()):
        raise ValueError("示例目录异常")
    if target.exists():
        if target.read_bytes() != content:
            raise FileExistsError(f"示例文件冲突，未覆盖 {target.name}")
    else:
        target.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        # Atomic publish makes a first run interrupted by a crash resumable.
        with NamedTemporaryFile(dir=target.parent, delete=False) as tmp:
            temp = Path(tmp.name)
            try:
                tmp.write(content)
                tmp.close()
                temp.replace(target)
            finally:
                temp.unlink(missing_ok=True)
    return target.relative_to(storage).as_posix()


def _vault(db, storage, row, timestamp):
    key = row["id"]
    path = _media(storage, "vault", key, row)
    refs = []
    for i, ref in enumerate(row["references"]):
        data = {k: ref[k] for k in ("width", "height", "mime_type", "asset_format", "field", "role")}
        data["file_path"] = _media(storage, "vault/refs", f"{key}_{i}", ref)
        refs.append(data)
    db.execute(
        """INSERT INTO vault_items
           (id, source_type, submission_type, preset_name, file_path, width, height, mime_type,
            asset_format, prompt, reference_assets_json, engine_label, template_id, model_id,
            params_json, direction, sub_category, tags_json, ai_classified, status,
            applicant_name, reviewer_name, created_at, reviewed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'approved',
                   '张伟', '林晨', ?, ?)""",
        (key, row["source_type"], row["submission_type"], row["preset_name"], path,
         row["width"], row["height"], row["mime_type"], row["asset_format"], row["prompt"],
         _json(refs), row["engine_label"], row["template_id"], row["model_id"], _json(row["params"]),
         row["direction"], row["sub_category"], _json(row["tags"]), row["ai_classified"], timestamp, timestamp),
    )
    if "preset" in row:
        preset = row["preset"]
        pid = key.replace("vault_", "preset_", 1)
        reusable = [dict(refs[index], vault_index=index) for index in preset["refs"]]
        db.execute(
            """INSERT INTO style_presets
               (id, vault_item_id, name, base_template_id, cover_file_path, prompt, reference_assets_json,
                params_json, direction, sub_category, tags_json, creator_name, status, created_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '张伟', 'active', ?)""",
            (pid, key, preset["name"], preset["base_template_id"], path, preset["prompt"], _json(reusable),
             _json(preset["params"]), row["direction"], row["sub_category"], _json(row["tags"]), timestamp),
        )
        db.execute("UPDATE vault_items SET linked_preset_id=? WHERE id=?", (pid, key))


def _board(db, storage, project, timestamp):
    pid = project["id"]
    db.execute(
        "INSERT INTO projects (id, name, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
        (pid, project["name"], project["description"], timestamp, timestamp),
    )
    assets = {image["id"]: image for image in project["assets"]}

    def add_image(image):
        folder = "uploads" if image["kind"] == "upload" else "outputs"
        path = _media(storage, folder, image["id"], image)
        db.execute(
            """INSERT INTO assets (id, project_id, kind, file_path, width, height, mime_type, source_task_id,
               parent_asset_id, is_adopted, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)""",
            (image["id"], pid, image["kind"], path, image["width"], image["height"], image["mime_type"],
             image["source_task_id"], image["parent_asset_id"], image["is_adopted"], timestamp),
        )

    for image in assets.values():
        if not image["source_task_id"]:
            add_image(image)
    # These are four completed project recipes, not jobs to enqueue or recover.
    for task in project["tasks"]:
        binding = {k: task[k] for k in ("workflow_code", "effective_inputs")}
        db.execute(
            """INSERT INTO tasks
               (id, client_request_id, project_id, template_id, source_node_id, parent_asset_id,
                params_json, execution_mode, binding_json, phase, status, progress,
                output_asset_ids_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, 'runninghub_workflow', ?, 'done', 'succeeded', 100, ?, ?, ?)""",
            (task["id"], "example_" + task["id"], pid, task["template_id"], task["source_node_id"],
             task["parent_asset_id"], _json(task["inputs"]), _json(binding), _json(task["output_asset_ids"]),
             timestamp, timestamp),
        )
        for aid in task["output_asset_ids"]:
            add_image(assets[aid])
    nodes = []
    for node in project["nodes"]:
        image = assets[node["asset_id"]]
        nodes.append({**node, "url": f"/api/v1/assets/{image['id']}/file", "kind": image["kind"],
                      "mime_type": image["mime_type"], "task_id": image["source_task_id"],
                      "parent_asset_id": image["parent_asset_id"]})
    db.execute(
        """INSERT INTO canvas_states (project_id, revision, viewport_json, nodes_json, edges_json, updated_at)
           VALUES (?, 1, ?, ?, ?, ?)""",
        (pid, _json(project["viewport"]), _json(nodes), _json(project["edges"]), timestamp),
    )
    db.execute("UPDATE projects SET cover_asset_id=? WHERE id=?", (project["cover_asset_id"], pid))


def install_examples(db, storage):
    """Called inside the same transaction that creates the first creation_stream row."""
    catalog = json.loads((CATALOG / "catalog.json").read_text("utf-8"))
    if catalog["version"] != 1:
        raise ValueError("不支持的示例版本")
    start = datetime.now(timezone.utc)
    for key, install in (("vault", _vault), ("projects", _board)):
        for index, row in enumerate(catalog[key], 1):
            install(db, storage, row, (start - timedelta(minutes=index)).isoformat())
