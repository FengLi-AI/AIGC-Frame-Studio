"""生成带有显眼演示标记的本地图片，让设计师能够体验完整的出图流程。"""

import asyncio
from concurrent.futures import ThreadPoolExecutor
import hashlib
import math
from pathlib import Path
from typing import Callable

from PIL import Image, ImageDraw, ImageOps

from app.common import run_file_operation
from .image_sizes import requested_size

STEP_SECONDS = 0.55
# Each 4K RGB canvas alone can occupy 64 MiB in Pillow. Bound concurrent
# rasterizations independently of the number of projects waiting for previews.
_PREVIEWS = ThreadPoolExecutor(max_workers=2, thread_name_prefix="mock-preview")


def _preview_size(inputs, template_id):
    ratio = inputs.get("aspect_ratio", "1:1")
    if template_id == "free_create" and inputs.get("resolution") in ("1K", "2K", "4K"):
        return requested_size(ratio, inputs["resolution"])
    numerator, denominator = map(int, ratio.split(":"))
    scale = 768 / max(numerator, denominator)
    return max(1, round(numerator * scale)), max(1, round(denominator * scale))


def _tile(path, size):
    with Image.open(path) as original:
        # JPEG can downsample while decoding. Avoid expanding a full-resolution
        # reference to RGB merely to make a small tile.
        orientation = original.getexif().get(274, 1)
        original.draft("RGB", size[::-1] if orientation in (5, 6, 7, 8) else size)
        if orientation in range(2, 9):
            ImageOps.exif_transpose(original, in_place=True)
        tile = ImageOps.fit(original, size)
        if tile.mode == "RGB":
            return tile
        with tile:
            return tile.convert("RGB")


def _render_preview(target: Path, inputs: dict, template_id: str, source: Path | None, index: int, references):
    if template_id == "free_create" and inputs.get("resolution") in ("1K", "2K", "4K") and source and not references:
        references = [source]
    if references:
        size = _preview_size(inputs, template_id)
        if len(references) == 1:
            image = _tile(references[0], size)
        else:
            image = Image.new("RGB", size, "#edf3f6")
            cols = math.ceil(math.sqrt(len(references)))
            rows = math.ceil(len(references) / cols)
            for slot, path in enumerate(references):
                row, col = divmod(slot, cols)
                left, right = col * size[0] // cols, (col + 1) * size[0] // cols
                top, bottom = row * size[1] // rows, (row + 1) * size[1] // rows
                if right > left and bottom > top:
                    with _tile(path, (right - left, bottom - top)) as tile:
                        image.paste(tile, (left, top))
    elif source:
        with Image.open(source) as original:
            image = ImageOps.exif_transpose(original).convert("RGB")
            image.thumbnail((1024, 1024))
    else:
        size = _preview_size(inputs, template_id)
        image = Image.new("RGB", size, "#edf3f6")
        seed = f"{template_id}|{inputs.get('prompt', '')}|{index}".encode()
        hue = hashlib.sha256(seed).digest()
        color = tuple(70 + value % 135 for value in hue[:3])
        w, h = size
        shapes = ImageDraw.Draw(image)
        shapes.rectangle((w // 8, h // 5, 5 * w // 8, 4 * h // 5), fill=color)
        shapes.ellipse((w // 2, h // 4, 7 * w // 8, 3 * h // 4), fill="#f0bc88")
    with image:
        draw = ImageDraw.Draw(image)
        label = f"MOCK PREVIEW  /  {template_id}  /  {index + 1}"
        top = max(0, image.height - 34)
        draw.rectangle((0, top, image.width, image.height), fill="#1f3446")
        draw.text((8, top + 6), label, fill="white")
        image.save(target, format="PNG", compress_level=3)


async def render(targets: list[Path], inputs: dict, template_id: str, source: Path | None,
                 on_progress: Callable[[int], None], references: list[Path] | None = None) -> None:
    for progress in (18, 40, 64, 85):
        await asyncio.sleep(STEP_SECONDS)
        on_progress(progress)
    for index, target in enumerate(targets):
        await run_file_operation(
            _render_preview, target, inputs, template_id, source, index, references, executor=_PREVIEWS
        )
