"""按执行渠道区分已登记工作流表单和早期通用模板表单。"""

import re
from typing import Any


def field(key: str, label: str, kind: str, **attributes: Any) -> dict:
    return {"key": key, "label": label, "type": kind, **attributes}


PROMPT = field("prompt", "画面描述", "textarea")
STYLE_IMAGE = field("style_image_asset_id", "风格参考图", "image", required=False)
BASE_IMAGE = field("base_image_asset_id", "原图", "image", required=True)

LEGACY_TEMPLATES = [
    (
        "white_model_render", "白模转效果图", "spatial", "保留白模的空间结构，探索材质与灯光。",
        [
            field("base_image_asset_id", "白模图", "image", required=True),
            field("style", "空间风格", "select", options=["现代极简", "自然木质", "未来科技"], default="现代极简"),
            PROMPT, STYLE_IMAGE,
            field("strength", "结构还原度", "slider", min=0, max=1, step=0.05, default=0.75),
        ],
    ),
    (
        "concept_generate", "概念灵感生成", "spatial", "从一句描述生成展厅概念图或海报主视觉。",
        [
            dict(PROMPT, required=True), STYLE_IMAGE,
            field("aspect_ratio", "用途比例", "select", options=["16:9", "3:4", "1:1"], default="1:1"),
            field("batch_size", "生成张数", "number", min=1, max=4, step=1, default=1),
        ],
    ),
    (
        "graphic_asset_icon", "平面素材与 Icon 生成", "graphic", "生成图标、装饰元素和物料素材。",
        [
            field("prompt", "元素描述", "textarea", required=True),
            field("style", "素材风格", "select", options=["扁平 Icon", "3D 渲染", "极简线条", "装饰纹理"], default="扁平 Icon"),
            field("background", "背景选项", "select", options=["纯白底", "纯色底", "尝试抠图透明底"], default="纯白底"),
        ],
    ),
    (
        "image_refine_inpaint", "效果图优化与局部调整", "refine", "优化整张图，或在涂抹区域内调整细节。",
        [
            BASE_IMAGE,
            field("mode", "调整方式", "select", options=["global", "inpaint"],
                  option_labels={"global": "全局高清优化", "inpaint": "局部涂抹重绘"}, default="global"),
            field("mask_image_asset_id", "涂抹遮罩", "mask", visible_if={"mode": "inpaint"}, required_if={"mode": "inpaint"}),
            field("prompt", "修改描述", "textarea"),
        ],
    ),
]


LEGACY_FIELDS_BY_TEMPLATE = {key: fields for key, _, _, _, fields in LEGACY_TEMPLATES}

WITH_REFERENCE = {"style_image_asset_id": True}
WITHOUT_REFERENCE = {"style_image_asset_id": False}

TEMPLATES = [
    (
        "white_model_render", "白模转效果图", "spatial", "上传白模和风格参考图，比较商业和开源渲染方案。",
        [
            field("engine", "渲染引擎", "select", options=["commercial", "opensource"],
                  option_labels={"commercial": "Nano Banana", "opensource": "Depth + Redux"}, default="commercial"),
            field("base_image_asset_id", "白模或线稿图", "image", required=True),
            field("style_image_asset_id", "风格参考图", "image", required=True),
            field("prompt", "空间设计要求", "textarea", required=True),
            field("resolution", "输出清晰度", "select", options=["1k", "2k"],
                  option_labels={"1k": "1K", "2k": "2K"}, default="1k", visible_if={"engine": "commercial"}),
            field("style_weight", "风格参考强度", "slider", min=0.3, max=1.2, step=0.05, default=1.0,
                  visible_if={"engine": "opensource"}),
        ],
    ),
    (
        "concept_generate", "概念灵感生成", "spatial", "用文字生成概念图，或上传一张参考图继续调整。",
        [
            field("prompt", "画面或修改描述", "textarea", required=True),
            field("style_image_asset_id", "参考图", "image"),
            field("aspect_ratio", "画幅比例", "select", options=["16:10", "1:1", "3:4", "9:16"],
                  default="16:10", visible_if=WITHOUT_REFERENCE),
            field("batch_size", "生成张数", "number", min=1, max=4, step=1,
                  default=1, visible_if=WITHOUT_REFERENCE),
            field("denoise", "重绘幅度", "slider", min=0.35, max=0.85, step=0.05,
                  default=0.60, visible_if=WITH_REFERENCE),
        ],
    ),
    (
        "graphic_asset_icon", "平面素材与 Icon 生成", "graphic", "生成带透明 Alpha 通道的 PNG 素材和图标。",
        [
            field("prompt", "主体描述", "textarea", required=True),
            field("style", "素材风格", "select", options=["扁平 Icon", "3D 渲染", "极简线条", "装饰纹理"],
                  default="扁平 Icon"),
            # 只登记了这一个 ComfyUI 枚举，其他比例需工作流维护者确认。
            field("aspect_ratio", "画幅比例", "select", options=["1:1"], default="1:1"),
        ],
    ),
    (
        "image_refine_inpaint", "效果图优化与局部调整", "refine", "按文字指令调整原图，或将图片高清放大。",
        [
            field("mode", "调整方式", "select", options=["edit", "upscale"],
                  option_labels={"edit": "局部指令改图", "upscale": "高清放大精修"}, default="edit"),
            field("base_image_asset_id", "待处理原图", "image", required=True),
            field("prompt", "修改指令", "textarea", visible_if={"mode": "edit"}, required_if={"mode": "edit"}),
            field("new_resolution", "目标清晰度", "select", options=["2048", "3840"],
                  option_labels={"2048": "2K 标清精修", "3840": "4K 超清交付"},
                  default="2048", visible_if={"mode": "upscale"}),
        ],
    ),
]

TEMPLATE_WORKFLOWS = {
    "white_model_render": ("WF3A", "WF3B"),
    "concept_generate": ("WF1", "WF1B"),
    "graphic_asset_icon": ("WF2",),
    "image_refine_inpaint": ("WF4A", "WF4B"),
}


def recommend_template(prompt: str, has_reference_images: bool) -> str | None:
    """Match the creation page's four template intents in the same priority order."""
    # A sketch can be an illustration inside a poster. Don't turn a layout brief
    # into a two-image space rendering just because it mentions line drawings.
    if re.search(r"海报|版式|排版|折页|邀请函", prompt) and not re.search(
        r"白模转|线稿转|透明底|免抠|抠图|替换|换成|改成|去掉|重绘|高清放大|精修", prompt
    ):
        return None
    if re.search(r"白模|素模|线稿|sketchup|\bsu\b|3ds|c4d|毛坯|体块|模型转|草图转|转效果图", prompt, re.I):
        return "white_model_render"
    if re.search(r"图标|3d\s*icons?|(?<![a-z])icons?(?![a-z])|透明底|免抠|抠图|png\s*素材|贴纸|徽章|平面素材|导视标识|logo\s*素材", prompt, re.I):
        return "graphic_asset_icon"
    if re.search(r"局部|修改|替换|换成|改成|去掉|消除|重绘|高清放大|变清晰|精修|换材质|换灯光|去杂物", prompt):
        return "image_refine_inpaint"
    if re.search(r"海报|排版|版式|主视觉|底纹|平面稿", prompt):
        return None
    if re.search(r"展厅|展馆|美陈|快闪|展台|展位|中庭装置|博物馆|规划馆|门头|展陈|人文走廊|长廊|文化墙|序厅|空间方案", prompt):
        return "white_model_render" if has_reference_images else "concept_generate"
    return None
