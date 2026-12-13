"""Snapshot a personal asset and its recipe before publishing a review request."""

import asyncio
from contextlib import nullcontext
import json
from pathlib import Path
import shutil
import struct
from weakref import WeakValueDictionary

from PIL import Image

from app.cli_providers import PROVIDERS
from app.common import ApiError, new_id, now, run_file_operation
from app.routers.assets import IMAGE_FORMATS
from app.services import vault_classifier
from app.services.task_images import asset_refs, normalize_image_inputs
from app.services.task_manager import read_task
from app.services.vault_files import image_info
from app.vault_store import vault_dict, vault_path


def _workflow_required():
    return ApiError(422, "TEMPLATE_WORKFLOW_REQUIRED", "请选择由底层工作流生成的成图来申请风格模板。")


def _source_path(storage, asset):
    directories = {"output": "outputs", "upload": "uploads", "mask": "masks"}
    path = (storage / asset["file_path"]).resolve()
    if not path.is_relative_to(storage / directories[asset["kind"]]) or not path.is_file():
        raise ApiError(404, "ASSET_FILE_NOT_FOUND", "找不到申请使用的本地图片。")
    return path


def _reference_role(template_id, field):
    if field == "base_image":
        return "白模或线稿图" if template_id == "white_model_render" else "原图"
    if field == "style_image" or (field == "reference_image" and template_id == "white_model_render"):
        return "参考图" if template_id == "concept_generate" else "风格参考图"
    if field == "mask_image":
        return "遮罩图"
    return "参考图"


def recipe_param_names(template):
    """Only persist reusable public form controls, never source IDs or provider bindings."""
    fields = json.loads(template["ui_schema_json"]).get("fields", []) if template else []
    names = {f["key"] for f in fields if f["type"] not in ("image", "mask")}
    return names | {"aspect_ratio", "batch_size", "resolution", "style", "background", "mode",
                    "engine", "strength", "style_weight", "denoise", "guidance", "new_resolution",
                    "width", "height", "seed", "noise_seed"}


def snapshot_source(db, storage, asset_id):
    """Return portable metadata plus ordered paths (main first). No provider credentials travel."""
    storage = Path(storage).resolve()
    with db.read() as conn:
        asset = conn.execute("SELECT * FROM assets WHERE id=?", (asset_id,)).fetchone()
        if asset is None:
            # A designer may promote an approved asset after deleting the original canvas.
            saved = conn.execute("""SELECT * FROM vault_items WHERE COALESCE(source_asset_id, local_asset_id)=?
                                  AND status='approved' ORDER BY rowid DESC LIMIT 1""", (asset_id,)).fetchone()
            if saved:
                refs = json.loads(saved["reference_assets_json"])
                recipe = {key: saved[key] for key in ("source_type", "source_asset_id", "source_project_id",
                                                       "template_id", "model_id", "engine_label", "prompt")}
                known_workflow = saved["source_type"] in ("generated", "template_sync") and not saved["model_id"] and bool(
                    conn.execute("SELECT 1 FROM templates WHERE id=? AND id<>'free_create' AND archived=0", (saved["template_id"],)).fetchone()
                )
                recipe.update(source_asset_id=asset_id, params=json.loads(saved["params_json"]),
                              refs=[{"field": r.get("field", f"reference_{index}"), "role": r["role"]}
                                    for index, r in enumerate(refs, 1)],
                              source_execution_mode="archived_workflow" if known_workflow else None,
                              workflow_eligible=known_workflow)
                return recipe, [vault_path(storage, row["file_path"]) for row in (saved, *refs)]
            raise ApiError(404, "ASSET_NOT_FOUND", "找不到申请使用的素材。")
        files = [_source_path(storage, asset)]
        recipe = {"source_type": "generated" if asset["kind"] == "output" else "local_upload",
                  "source_asset_id": asset_id, "source_project_id": asset["project_id"],
                  "template_id": None, "model_id": None, "engine_label": None,
                  "prompt": None, "params": {}, "workflow_eligible": False, "source_execution_mode": None, "refs": []}
        if asset["kind"] != "output" or not asset["source_task_id"]:
            if recipe["source_type"] == "local_upload":
                recipe["engine_label"] = "本地参考图"
            return recipe, files

        task = read_task(conn, asset["source_task_id"])
        if task["project_id"] != asset["project_id"]:
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "资产与来源任务所属项目不一致。")
        template = conn.execute("SELECT * FROM templates WHERE id=?", (task["template_id"],)).fetchone()
        model_id, template_id = task["model_id"], task["template_id"]
        workflow = bool(template and not template["archived"] and template_id != "free_create" and task["status"] == "succeeded"
                        and task["execution_mode"] in ("runninghub_workflow", "runninghub_webapp", "comfyui", "mock")
                        and not model_id)
        endpoint_name = conn.execute(
            "SELECT json_extract(binding_json, '$.endpoint.name') FROM tasks WHERE id=?", (task["id"],)
        ).fetchone()[0]
        if not endpoint_name and model_id:
            model = conn.execute("SELECT name FROM model_endpoints WHERE id=?", (model_id,)).fetchone()
            cli = PROVIDERS.get(model_id.removeprefix("cli_"))
            endpoint_name = model["name"] if model else (cli.name if cli else model_id)
        inputs = normalize_image_inputs(template_id, task["effective_inputs"])
        refs = asset_refs(inputs)
        if "style_image" in refs and refs.get("reference_image") == refs["style_image"]:
            refs.pop("reference_image")

        param_names = recipe_param_names(template)
        prompt = inputs.get("prompt")
        recipe.update(template_id=template_id if workflow else None, model_id=model_id,
                      engine_label=endpoint_name or (template["name"] if template else None),
                      prompt=prompt if isinstance(prompt, str) and prompt.strip() else None,
                      params={k: v for k, v in inputs.items() if k in param_names and k != "prompt" and v is not None},
                      workflow_eligible=workflow, source_execution_mode=task["execution_mode"])
        for field, ref_id in refs.items():
            ref = conn.execute("SELECT * FROM assets WHERE id=? AND project_id=?",
                               (ref_id, asset["project_id"])).fetchone()
            if ref is None:
                raise ApiError(404, "ASSET_FILE_NOT_FOUND", "来源配方中的参考图已丢失。")
            files.append(_source_path(storage, ref))
            recipe["refs"].append({"field": field, "role": _reference_role(template_id, field)})
    return recipe, files


def existing_submission(conn, source_asset_id, submission_type, preset_name):
    """Inside BEGIN IMMEDIATE: find a live application, or upgrade an ordinary pending one."""
    if source_asset_id is None:
        return None
    rows = conn.execute("""SELECT * FROM vault_items WHERE COALESCE(source_asset_id, local_asset_id)=?
                           AND status IN ('pending','approved')
                           ORDER BY (submission_type=?) DESC, (status='pending') DESC, rowid DESC""",
                        (source_asset_id, submission_type)).fetchall()
    if not rows:
        return None
    row = rows[0]
    if submission_type == "asset" or row["submission_type"] == "template":
        return vault_dict(row)
    if row["source_type"] != "generated" or not row["template_id"] or row["template_id"] == "free_create":
        raise _workflow_required()
    if row["status"] == "approved":
        return None  # The approved asset stays on display during its new template review.
    conn.execute("UPDATE vault_items SET submission_type='template', preset_name=? WHERE id=?",
                 (preset_name, row["id"]))
    return vault_dict(conn.execute("SELECT * FROM vault_items WHERE id=?", (row["id"],)).fetchone())


def _copy_bytes(stream, storage, directory, extension, created):
    folder = (storage / "vault" / directory).resolve()
    if not folder.is_relative_to(storage / "vault"):
        raise ApiError(422, "INVALID_IMAGE", "资产库存储目录无效。")
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = folder / (new_id("image") + extension)
    stream.seek(0)
    with path.open("xb") as output:
        created.append(path)
        shutil.copyfileobj(stream, output, length=1024 * 1024)
    return path


def _store_image(source, storage, directory, created, allow_svg=False):
    # Paths come from the local DB. Hybrid and upload handlers supply opened multipart files.
    with (source.open("rb") if isinstance(source, Path) else nullcontext(source)) as stream:
        try:
            stream.seek(0)
            if allow_svg and stream.read(1024).lstrip(b"\xef\xbb\xbf \t\r\n").startswith(b"<"):
                path = _copy_bytes(stream, storage, directory, ".svg", created)
                width, height, _, mime = image_info(path)
                return {"file_path": str(path.relative_to(storage)), "width": width, "height": height,
                        "mime_type": mime, "asset_format": "svg"}
            stream.seek(0)
            formats = tuple(IMAGE_FORMATS) if directory == "refs" else ("PNG", "JPEG", "WEBP")
            with Image.open(stream, formats=formats) as im:
                fmt = im.format
                im.verify()
            stream.seek(0)
            with Image.open(stream, formats=(fmt,)) as im:
                im.load()
                size = im.size
                transparent = (fmt == "PNG" and ("A" in im.getbands() or "transparency" in im.info)
                               and im.convert("RGBA").getchannel("A").getextrema()[0] < 255)
            stream.seek(0)
        except (ValueError, OSError, SyntaxError, struct.error, Image.DecompressionBombError) as exc:
            message = "配方中有无效的参考图。" if directory == "refs" else "请提供有效的 PNG、JPEG 或 WebP 图片。"
            raise ApiError(422, "INVALID_IMAGE", message) from exc
        suffix, mime = IMAGE_FORMATS[fmt]
        ext = suffix.lstrip(".")
        path = _copy_bytes(stream, storage, directory, suffix, created)
        return {"file_path": str(path.relative_to(storage)), "width": size[0], "height": size[1],
                "mime_type": mime, "asset_format": "transparent_png" if transparent else ext}


def _copy_images(recipe, files, storage, created):
    if len(files) != 1 + len(recipe["refs"]):
        raise ApiError(422, "INVALID_ASSET_REFERENCE", "配方与参考图数量不一致。")
    try:
        generated = recipe["source_type"] != "local_upload"
        image = _store_image(files[0], storage, "", created, allow_svg=generated)
        if image["asset_format"] == "svg":
            image["svg_file_path"] = image["file_path"]
        refs = []
        for source, role in zip(files[1:], recipe["refs"]):
            info = _store_image(source, storage, "refs", created, allow_svg=generated)
            refs.append({**info, "field": role["field"], "role": role["role"]})
        return image, refs
    except FileNotFoundError as exc:
        raise ApiError(404, "ASSET_FILE_NOT_FOUND", "来源图片已被清理，请重新选择素材。") from exc


def _json(value):
    return json.dumps(value, ensure_ascii=False, allow_nan=False)


async def save_submission(db, storage, recipe, files, submission_type, preset_name, applicant_name):
    storage = Path(storage).resolve()
    source_id = recipe["source_asset_id"]
    if submission_type == "template":
        if not recipe["workflow_eligible"]:
            raise _workflow_required()
        if not isinstance(preset_name, str) or not 1 <= len(preset_name.strip()) <= 60:
            raise ApiError(422, "INVALID_REQUEST", "请填写 1 至 60 字的风格模板名称。")
        preset_name = preset_name.strip()
    else:
        preset_name = None
    # Coalesce concurrent classification requests for the same source on this server.
    if not hasattr(db, "_vault_locks"):
        db._vault_locks = WeakValueDictionary()
    lock = db._vault_locks.setdefault(source_id, asyncio.Lock()) if source_id else asyncio.Lock()
    async with lock:
        with db.write() as conn:
            existing = existing_submission(conn, source_id, submission_type, preset_name)
        if existing:
            return existing

        created = []
        committed = False
        try:
            image, refs = await run_file_operation(_copy_images, recipe, files, storage, created)
            cat = await vault_classifier.classify(db, storage / image["file_path"], recipe["prompt"], recipe["template_id"])
            values = {**image, "id": new_id("vault"), "source_type": recipe["source_type"],
                      "source_asset_id": source_id if recipe["source_type"] != "local_upload" else None,
                      "local_asset_id": source_id if recipe["source_type"] == "local_upload" else None,
                      "source_project_id": recipe["source_project_id"],
                      "submission_type": submission_type, "preset_name": preset_name, "prompt": recipe["prompt"],
                      "reference_assets_json": _json(refs), "engine_label": recipe["engine_label"],
                      "template_id": recipe["template_id"], "model_id": recipe["model_id"],
                      "params_json": _json(recipe["params"]), "direction": cat["direction"],
                      "sub_category": cat["sub_category"], "tags_json": _json(cat["tags"]),
                      "ai_classified": int(cat["ai_classified"]), "status": "pending",
                      "applicant_name": applicant_name, "created_at": now()}
            with db.write() as conn:
                existing = existing_submission(conn, source_id, submission_type, preset_name)
                if existing:
                    return existing
                conn.execute(f"INSERT INTO vault_items ({', '.join(values)}) "
                             f"VALUES ({', '.join(':' + key for key in values)})", values)
                item = vault_dict(conn.execute("SELECT * FROM vault_items WHERE id=?", (values["id"],)).fetchone())
            committed = True
            return item
        finally:
            if not committed:
                for path in created:
                    path.unlink(missing_ok=True)
