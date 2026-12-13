"""Copy vault files into a project without sharing its file ownership."""
import re
import shutil
from pathlib import Path
from xml.etree import ElementTree

from PIL import Image

from app.common import ApiError, asset_dict, new_id, now, require_project
from app.routers.assets import IMAGE_FORMATS


def _svg_size(path):
    # File responses for SVG are also sandboxed. Avoid parsing any XML declarations
    # that could expand external or internal entities.
    if path.stat().st_size > 32 * 1024 * 1024:
        raise ValueError("SVG too large")
    data = path.read_bytes()
    if b"\x00" in data or b"<!doctype" in data.lower() or b"<!entity" in data.lower():
        raise ValueError("unsupported SVG declaration")
    svg = ElementTree.fromstring(data)
    if svg.tag not in ("svg", "{http://www.w3.org/2000/svg}svg"):
        raise ValueError("not an SVG")
    viewbox = (svg.get("viewBox") or "").replace(",", " ").split()
    dimensions = []
    for i, key in enumerate(("width", "height")):
        value = svg.get(key, "").removesuffix("px")
        if not re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", value) and len(viewbox) == 4:
            value = viewbox[2 + i]
        size = round(float(value))
        if not 1 <= size <= 100000:
            raise ValueError("invalid SVG dimension")
        dimensions.append(size)
    return (*dimensions, ".svg", "image/svg+xml")


def image_info(path):
    try:
        with path.open("rb") as source:
            start = source.read(1024).lstrip(b"\xef\xbb\xbf \t\r\n")
        if start.startswith(b"<"):
            return _svg_size(path)
        with Image.open(path, formats=list(IMAGE_FORMATS)) as image:
            width, height = image.size
            extension, media_type = IMAGE_FORMATS[image.format]
            image.verify()
        return width, height, extension, media_type
    except (OSError, ValueError, SyntaxError, OverflowError, Image.DecompressionBombError) as exc:
        raise ApiError(422, "INVALID_IMAGE", "公共库图片无法读取或尺寸无效。") from exc


def clone_files(conn, storage, project_id, main, refs, cleanup):
    """Register files within the caller's write transaction and rollback stack."""
    require_project(conn, project_id)
    timestamp = now()

    def clone(path, kind):
        width, height, extension, mime = image_info(path)
        asset_id = new_id("asset")
        folder = "masks" if kind == "mask" else "uploads"
        relative = Path(folder) / (asset_id + extension)
        target = storage / relative
        if target.parent.resolve() != storage / folder:
            raise ApiError(422, "INVALID_IMAGE", "目标项目的图片存储目录无效。")
        with target.open("xb") as out:
            cleanup.callback(target.unlink, missing_ok=True)
            with path.open("rb") as src:
                shutil.copyfileobj(src, out, length=1024 * 1024)
        conn.execute("""INSERT INTO assets (id,project_id,kind,file_path,width,height,mime_type,created_at)
                        VALUES (?,?,?,?,?,?,?,?)""",
                     (asset_id, project_id, kind, str(relative), width, height, mime, timestamp))
        return asset_dict(conn.execute("SELECT * FROM assets WHERE id=?", (asset_id,)).fetchone())

    asset = clone(main, "upload") if main is not None else None
    copies = [{"field": field, "role": role,
               "asset": clone(path, "mask" if field == "mask_image" or "遮罩" in role or role == "mask_image" else "upload")}
              for role, path, field in refs]
    if asset or copies:
        conn.execute("UPDATE projects SET updated_at=? WHERE id=?", (timestamp, project_id))
    return asset, copies
