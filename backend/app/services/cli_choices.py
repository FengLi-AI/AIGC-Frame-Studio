"""Task-scoped, uncommitted CLI results. No generation call on recovery."""
from hashlib import sha256
from io import BytesIO
import json
import os
from pathlib import Path
import re
import stat
from PIL import Image

from app.common import ApiError

LIMIT = 4
MAX_BYTES = 64 * 1024 * 1024


class SelectionRequired(ApiError):
    def __init__(self, choices):
        super().__init__(409, "CLI_SELECTION_REQUIRED",
                         f"本机返回 {len(choices)} 张图片。请选择其中一张保存，无需再次生成。")
        self.choices = choices


def candidate_path(storage, task_id, index):
    if not re.fullmatch(r"task_[0-9a-f]{32}", task_id) or not 0 <= index < LIMIT:
        raise ApiError(404, "CLI_CHOICE_MISSING", "找不到待选原图。")
    return Path(storage) / "outputs" / f"{task_id}.choice-{index}"


def _contents(path):
    with os.fdopen(os.open(path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) |
                           getattr(os, "O_NONBLOCK", 0)), "rb") as stream:
        info = os.fstat(stream.fileno())
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or not 0 < info.st_size <= MAX_BYTES:
            raise ValueError("invalid image")
        data = stream.read(MAX_BYTES + 1)
        if len(data) != info.st_size:
            raise ValueError("incomplete image")
    return data


def stage_choices(target, files, store):
    # Only internal paths issued by TaskManager may create a selection.
    name = re.fullmatch(r"(task_[0-9a-f]{32})\.0\.part", target.name)
    if not name or target.parent.name != "outputs" or not 2 <= len(files) <= LIMIT:
        raise ApiError(502, "CLI_EXECUTION_FAILED", f"本机 CLI 生成了 {len(files)} 个可收取的图像文件，请求为 1 张。")
    choices = []
    staged = []
    try:
        for i, source in enumerate(files):
            path = candidate_path(target.parent.parent, name[1], i)
            store(source, path)
            staged.append(path)
            data = _contents(path)
            with Image.open(BytesIO(data)) as image:
                image.load()
                choices.append({"sha256": sha256(data).hexdigest(), "mime": Image.MIME[image.format]})
    except Exception:
        for path in staged:
            path.unlink(missing_ok=True)
        raise
    raise SelectionRequired(choices)


def read_choice(db, storage, task_id, project_id, index):
    path = candidate_path(storage, task_id, index)
    with db.read() as conn:
        row = conn.execute(
            "SELECT * FROM tasks WHERE id=? AND project_id=? AND execution_mode='local_cli'",
            (task_id, project_id),
        ).fetchone()
    if row is None:
        raise ApiError(404, "TASK_NOT_FOUND", "项目内没有这个生成任务。")
    if row["status"] != "failed" or row["phase"] != "cli_choices":
        raise ApiError(409, "CLI_SELECTION_ENDED", "选片已结束，请刷新任务查看结果。")
    choices = json.loads(row["binding_json"]).get("cli_choices", [])
    if index >= len(choices):
        raise ApiError(404, "CLI_CHOICE_MISSING", "此候选图不存在。")
    try:
        data = _contents(path)
        if sha256(data).hexdigest() != choices[index]["sha256"]:
            raise ValueError
    except (OSError, ValueError):
        raise ApiError(409, "CLI_CHOICE_CHANGED", "待选原图缺失或内容已变化，没有导入。") from None
    return row, data, choices[index]["mime"]
