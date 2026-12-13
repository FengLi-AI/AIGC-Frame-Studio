import shutil
import struct
from pathlib import Path
from typing import Annotated, Literal

from fastapi import APIRouter, File, Form, Request, UploadFile
from fastapi.responses import FileResponse
from PIL import Image
from pydantic import BaseModel, ConfigDict

from app.common import ApiError, asset_dict, new_id, now, ok, require_project
from app.responses import Success, Asset


router = APIRouter(tags=["素材"])
AssetKind = Literal["upload", "mask", "output"]

# Use the decoded format to select the filename and content type. The filename
# and MIME type supplied by the browser are only presentation metadata.
IMAGE_FORMATS = {
    "PNG": (".png", "image/png"),
    "JPEG": (".jpg", "image/jpeg"),
    "WEBP": (".webp", "image/webp"),
    "GIF": (".gif", "image/gif"),
    "TIFF": (".tiff", "image/tiff"),
    "BMP": (".bmp", "image/bmp"),
    "AVIF": (".avif", "image/avif"),
    "ICO": (".ico", "image/x-icon"),
}


class AssetUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    is_adopted: bool


def inspect_image(file: UploadFile, kind: str):
    try:
        with Image.open(file.file, formats=list(IMAGE_FORMATS)) as image:
            image_format = image.format
            if kind == "mask" and image_format != "PNG":
                raise ApiError(422, "MASK_REQUIRES_PNG", "请上传 PNG 格式的遮罩图")
            size = image.size
            image.verify()
        # Some decoders only detect truncated pixel data when loading it.
        file.file.seek(0)
        with Image.open(file.file, formats=[image_format]) as image:
            image.load()
        file.file.seek(0)
    except (OSError, ValueError, SyntaxError, struct.error, Image.DecompressionBombError) as exc:
        raise ApiError(422, "INVALID_IMAGE", "图片无效、过大或格式不受支持") from exc
    return size, IMAGE_FORMATS[image_format]


def validate_parent(conn, project_id: str, parent_asset_id: str | None):
    require_project(conn, project_id)
    if parent_asset_id is None:
        return
    parent = conn.execute(
        "SELECT 1 FROM assets WHERE project_id = ? AND id = ?", (project_id, parent_asset_id)
    ).fetchone()
    if parent is None:
        raise ApiError(422, "INVALID_PARENT_ASSET", "来源素材不存在或不属于当前项目")


@router.post("/assets/upload", response_model=Success[Asset])
def upload_asset(
    request: Request,
    file: Annotated[UploadFile, File()],
    project_id: Annotated[str, Form()],
    kind: Annotated[Literal["upload", "mask"], Form()],
    parent_asset_id: Annotated[str | None, Form()] = None,
):
    state = request.app.state
    with state.db.read() as conn:
        validate_parent(conn, project_id, parent_asset_id)

    (width, height), (extension, mime) = inspect_image(file, kind)
    asset_id = new_id("asset")
    relative = Path("masks" if kind == "mask" else "uploads") / (asset_id + extension)
    path = state.storage / relative
    created = False
    try:
        with path.open("xb") as destination:
            created = True
            shutil.copyfileobj(file.file, destination, length=1024 * 1024)
        timestamp = now()
        with state.db.write() as conn:
            # Project deletion may have raced the file copy.
            validate_parent(conn, project_id, parent_asset_id)
            conn.execute(
                """INSERT INTO assets (id, project_id, kind, file_path, width, height,
                       mime_type, parent_asset_id, is_adopted, created_at)
                   VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?)""",
                (asset_id, project_id, kind, str(relative), width, height, mime, parent_asset_id, timestamp),
            )
            conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (timestamp, project_id))
            row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
    except Exception:
        if created:
            path.unlink(missing_ok=True)
        raise
    return ok(asset_dict(row))


@router.get("/assets/{asset_id}/file", response_class=FileResponse, responses={
    200: {"description": "本地素材的原始图片字节", "content": {"image/*": {"schema": {"type": "string", "format": "binary"}}}},
})
def get_asset_file(asset_id: str, request: Request):
    state = request.app.state
    with state.db.read() as conn:
        row = conn.execute("SELECT file_path, mime_type FROM assets WHERE id = ?", (asset_id,)).fetchone()
    if row is None:
        raise ApiError(404, "ASSET_NOT_FOUND", "找不到该素材")
    path = (state.storage / row["file_path"]).resolve()
    if not path.is_relative_to(state.storage) or not path.is_file():
        raise ApiError(404, "ASSET_FILE_NOT_FOUND", "本地素材文件不存在")
    headers = {"Cache-Control": "private, max-age=86400, immutable", "X-Content-Type-Options": "nosniff"}
    if row["mime_type"] == "image/svg+xml":
        headers["Content-Security-Policy"] = "sandbox; default-src 'none'; style-src 'unsafe-inline'"
    return FileResponse(path, media_type=row["mime_type"], headers=headers)


@router.get("/projects/{project_id}/assets", response_model=Success[list[Asset]])
def list_assets(project_id: str, request: Request, kind: AssetKind | None = None, is_adopted: bool | None = None):
    conditions = ["project_id = ?"]
    values = [project_id]
    if kind is not None:
        conditions.append("kind = ?")
        values.append(kind)
    if is_adopted is not None:
        conditions.append("is_adopted = ?")
        values.append(is_adopted)
    with request.app.state.db.read() as conn:
        require_project(conn, project_id)
        rows = conn.execute(
            f"SELECT * FROM assets WHERE {' AND '.join(conditions)} ORDER BY created_at DESC, rowid DESC", values
        ).fetchall()
    return ok([asset_dict(row) for row in rows])


@router.patch("/assets/{asset_id}", response_model=Success[Asset])
def update_asset(asset_id: str, body: AssetUpdate, request: Request):
    with request.app.state.db.write() as conn:
        cursor = conn.execute("UPDATE assets SET is_adopted = ? WHERE id = ?", (body.is_adopted, asset_id))
        if not cursor.rowcount:
            raise ApiError(404, "ASSET_NOT_FOUND", "找不到该素材")
        row = conn.execute("SELECT * FROM assets WHERE id = ?", (asset_id,)).fetchone()
        conn.execute("UPDATE projects SET updated_at = ? WHERE id = ?", (now(), row["project_id"]))
    return ok(asset_dict(row))
