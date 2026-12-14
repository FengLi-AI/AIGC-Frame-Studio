"""Resolve uploaded files and canvas references on the server, scoped to the active project."""
import json
import os
from pathlib import Path
from zipfile import BadZipFile, ZipFile

from app.agent.dify import Upload
from app.common import ApiError, new_id, now, require_canvas_project
from app.routers.assets import inspect_image
from app.routers.canvas import canvas_data

MIB = 1024 * 1024
IMAGES = {"image/jpeg": ".jpg", "image/png": ".png", "image/webp": ".webp"}
DOCUMENTS = {
    "pdf": "application/pdf",
    "pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    "txt": "text/plain",
}


def metadata(row):
    link = f"/api/v1/projects/{row['project_id']}/agent/attachments/{row['id']}/preview"
    return {"attachment_id": row["id"], "filename": row["filename"], "kind": row["kind"],
            "size_bytes": row["size_bytes"], "preview_url": link if row["kind"] == "image" else None}


def classify(file, extension):
    if file.size is None or not 0 < file.size <= 15 * MIB:
        raise ApiError(413, "FILE_SIZE", "请提供非空文件，图片最多 10 MB，文档最多 15 MB。")
    if extension in (".jpg", ".jpeg", ".png", ".webp"):
        if file.size > 10 * MIB:
            raise ApiError(413, "IMAGE_SIZE", "图片不可超过 10 MB。")
        _, (suffix, mime) = inspect_image(file, "upload")
        if mime in IMAGES and suffix == (".jpg" if extension == ".jpeg" else extension):
            return "image", suffix, mime
    elif extension == ".pdf":
        if file.file.read(5) == b"%PDF-":
            return "pdf", ".pdf", DOCUMENTS["pdf"]
    elif extension == ".pptx":
        try:
            with ZipFile(file.file) as archive:
                names = set(archive.namelist())
                if ({"[Content_Types].xml", "ppt/presentation.xml"} <= names
                        and len(names) <= 20000 and not any(i.flag_bits & 1 for i in archive.infolist())
                        and sum(i.file_size for i in archive.infolist()) <= 180 * MIB):
                    return "pptx", ".pptx", DOCUMENTS["pptx"]
        except (BadZipFile, ValueError, OSError):
            pass
    elif extension == ".txt":
        try:
            if "\0" not in file.file.read().decode("utf-8-sig"):
                return "txt", ".txt", DOCUMENTS["txt"]
        except UnicodeError:
            pass
    raise ApiError(422, "AGENT_FILE_FORMAT", "文件无效。请上传 PNG、JPEG、WebP、PDF、PPTX 或 UTF-8 文本。")


def store(state, pid, file):
    with state.db.read() as conn:
        require_canvas_project(conn, pid)
    name = Path((file.filename or "").replace("\\", "/")).name
    if not name or len(name) > 240 or any(ord(c) < 32 for c in name):
        raise ApiError(422, "INVALID_FILENAME", "文件名过长或无效。")
    kind, suffix, mime = classify(file, Path(name).suffix.lower())
    aid = new_id("att")
    relative = "agent_files/" + aid + suffix
    path = state.storage / relative
    file.file.seek(0)
    fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    try:
        with os.fdopen(fd, "wb") as dest:
            while block := file.file.read(256 * 1024):
                dest.write(block)
        with state.db.write() as conn:
            require_canvas_project(conn, pid)
            conn.execute("""INSERT INTO agent_files
                (id,project_id,filename,kind,mime_type,size_bytes,file_path,created_at)
                VALUES(?,?,?,?,?,?,?,?)""", (aid, pid, name, kind, mime, file.size, relative, now()))
            return metadata(attachment(conn, pid, aid))
    except Exception:
        path.unlink(missing_ok=True)
        raise


def attachment(conn, pid, aid):
    row = conn.execute("SELECT * FROM agent_files WHERE project_id=? AND id=?", (pid, aid)).fetchone()
    if not row:
        raise ApiError(404, "ATTACHMENT_NOT_FOUND", "当前项目中找不到这个附件，请重新添加。")
    return row


def file_path(storage, row, canvas=False):
    path = (storage / row["file_path"]).resolve()
    folders = ["uploads", "outputs"] if canvas else ["agent_files"]
    if not path.is_file() or not any(path.is_relative_to(storage / folder) for folder in folders):
        raise ApiError(404, "FILE_NOT_FOUND", "素材已失效，请重新添加。")
    return path


def asset_for(conn, pid, nodes, node_id, expected_id):
    node = nodes.get(node_id)
    if node and isinstance(node.get("asset_id"), str) and (not expected_id or node["asset_id"] == expected_id):
        asset = conn.execute("SELECT * FROM assets WHERE project_id=? AND id=? AND kind IN ('upload','output')",
                             (pid, node["asset_id"])).fetchone()
        if asset:
            return node, asset
    raise ApiError(409, "INVALID_CANVAS_REFERENCE", "当前画布的引用图片已移除或替换，请重新选图。")


def canvas_index(conn, pid):
    nodes = canvas_data(conn, pid)["nodes"]
    return {n["id"]: n for n in nodes if isinstance(n.get("id"), str)}


def source_brief(conn, pid, task_id):
    """Match the selected image to its own confirmed plan item, even for a batch."""
    if not task_id:
        return ""
    task = conn.execute("SELECT params_json FROM tasks WHERE id=? AND project_id=?", (task_id, pid)).fetchone()
    if not task:
        return ""
    prompt = str(json.loads(task["params_json"]).get("prompt") or "").strip()
    # The execution receipt and its saved items have the same order. Do not
    # infer the brief from the latest chat turn or a client-provided node title.
    row = conn.execute("""
        SELECT m.plan_card_json, t.key AS item_index
        FROM agent_messages m JOIN agent_executions e ON e.plan_id=m.plan_id AND e.project_id=m.project_id
        JOIN json_each(m.plan_card_json,'$.executed_task_ids') t
        WHERE m.project_id=? AND t.value=? LIMIT 1""", (pid, task_id)).fetchone()
    if row:
        item = json.loads(row["plan_card_json"])["items"][row["item_index"]]
        prompt = f'{item["title"][:42]} · {item["purpose"][:100]}。{prompt}'
    # The Chatflow reads 300 characters. Composition constraints often come last.
    return prompt if len(prompt) <= 300 else prompt[:219] + "…" + prompt[-80:]


def resolve(conn, storage, pid, body):
    refs, files, attachments = [], [], []
    nodes = canvas_index(conn, pid) if body.referenced_node_ids else {}
    expected = {r.node_id: r for r in body.references}
    for index, nid in enumerate(body.referenced_node_ids, 1):
        ref = expected.get(nid)
        node, asset = asset_for(conn, pid, nodes, nid, ref.asset_id if ref else None)
        path = file_path(storage, asset, canvas=True)
        mime = asset["mime_type"]
        if mime not in IMAGES or path.stat().st_size > 10 * MIB:
            raise ApiError(422, "CANVAS_IMAGE_SIZE", "画布引用支持 10 MB 以内的 PNG、JPEG 和 WebP 图片。")
        refs.append({"node_id": nid, "asset_id": asset["id"], "title": str(node.get("title") or "画布图片")[:100],
                     "width": asset["width"], "height": asset["height"], "image_index": index,
                     "prompt": source_brief(conn, pid, asset["source_task_id"]),
                     "markers": [m.model_dump() for m in ref.markers] if ref else []})
        files.append(Upload(path, mime, "canvas-" + str(index) + IMAGES[mime]))
    for aid in body.attachment_ids:
        row = attachment(conn, pid, aid)
        path = file_path(storage, row)
        attachments.append(metadata(row))
        files.append(Upload(path, row["mime_type"], "attachment-" + str(len(attachments)) + path.suffix))
    return refs, files, attachments


def enqueue_cleanup(conn, pid):
    conn.execute("""INSERT OR IGNORE INTO pending_file_deletes(file_path)
                 SELECT file_path FROM agent_files WHERE project_id=?""", (pid,))
