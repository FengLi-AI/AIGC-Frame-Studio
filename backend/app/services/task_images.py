"""Resolve form aliases into ordered project asset IDs before contacting any provider."""

from ..common import ApiError

IMAGE_KEYS = {"base_image", "style_image", "mask_image", "reference_image"}


def asset_refs(inputs):
    named = {}
    for key, value in inputs.items():
        if not key.endswith("_asset_id") and key not in IMAGE_KEYS:
            continue
        if isinstance(value, str):
            value = value.strip()
        if value is None or value == "":
            continue
        field = key.removesuffix("_asset_id")
        if not isinstance(value, str) or named.get(field, value) != value:
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "请为每个图片输入提供一个有效的素材 ID。")
        named[field] = value
    images = inputs.get("reference_image_asset_ids")
    if not images:
        return named
    # A canvas edit's base always comes first. The creation form also sends
    # style_image_asset_id=images[0] for v1, which must not duplicate that image.
    ordered = {"base_image": named["base_image"]} if "base_image" in named else {}
    roles = {value: key for key, value in named.items() if key != "mask_image"}
    seen = set(ordered.values())
    for index, asset_id in enumerate(images, 1):
        if asset_id not in seen:
            ordered[roles.get(asset_id, f"reference_{index}")] = asset_id
            seen.add(asset_id)
    return {**ordered, **named}


def normalize_image_inputs(template_id, raw):
    """Keep the original JSON intact for history, accepting all generations of the API."""
    values = dict(raw)
    source = values.pop("input_image_asset_id", None)
    if source is not None:
        if not isinstance(source, str) or not source.strip():
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "原图需要提供有效的本地素材 ID。")
        source = source.strip()
        if (values.get("base_image_asset_id") or values.get("base_image") or source) != source:
            raise ApiError(422, "INVALID_ASSET_REFERENCE", "两个原图字段指向不同素材。")
        values["base_image_asset_id"] = source

    if "reference_image_asset_ids" not in raw:
        return values
    images = raw["reference_image_asset_ids"]
    if not isinstance(images, list) or any(not isinstance(i, str) or not i.strip() for i in images):
        raise ApiError(422, "INVALID_ASSET_REFERENCE", "参考图请使用本地素材 ID 的数组。")
    values["reference_image_asset_ids"] = list(dict.fromkeys(i.strip() for i in images))
    # Existing ComfyUI templates expose named image slots. Fill only any missing
    # slots in their natural order; the preset validator checks for excess inputs.
    named = asset_refs({k: v for k, v in values.items() if k != "reference_image_asset_ids"})
    remaining = iter(i for i in values["reference_image_asset_ids"] if i not in named.values())
    slots = {
        "concept_generate": ("style_image",),
        "white_model_render": ("base_image", "style_image"),
        "image_refine_inpaint": ("base_image",),
    }.get(template_id, ())
    for slot in slots:
        if slot in named or (slot == "style_image" and "reference_image" in named):
            continue
        candidate = next(remaining, None)
        if candidate:
            values[slot + "_asset_id"] = candidate
    return values
