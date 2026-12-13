"""Department prompt policy, persisted settings, and local reference-image handling."""

from io import BytesIO
from pathlib import Path
from sqlite3 import Connection
import struct

from PIL import Image, ImageOps

from app.common import ApiError, now
from app.services.llm_client import ReferenceImage

DEFAULT_SYSTEM_PROMPT = (
    "你是公司设计部的资深平面与空间提示词优化师。只返回一段可直接用于生图的简洁提示词。"
    "保留原始主体、用途、品牌文字、数量、否定条件和指定风格。空间设计优先补全材质肌理、"
    "灯光色温与洗墙层次、机位和空间尺度；平面设计优先补全网格、视觉工艺、留白和背景。"
    "有参考图时以其可见信息为依据，不虚构尺寸或品牌。遇到冲突以用户已明确的设计要求为准。"
    "尊重指定的画幅、视角、左右留白与透明要求，不擅自补入品牌、人物、数量、色温或尺寸。"
    "局部修改先写清只改哪里、保留哪里。空间效果图不套海报排版，平面底图不生成空间样机。"
    "避免空泛修辞、冗长说明和 Markdown。按指定目标引擎的语言要求输出，保留画面内文字原文。"
)
DEFAULT_TEMPERATURE = 0.4
DIRECTION_LABELS = {"spatial": "空间或展陈设计", "graphic": "平面与视觉传达设计"}


def initialize_llm(conn: Connection) -> None:
    # Called inside Database.write(). Avoid executescript(), which implicitly commits.
    conn.execute("""CREATE TABLE IF NOT EXISTS llm_config (
        id INTEGER PRIMARY KEY CHECK(id=1), provider_type TEXT NOT NULL, base_url TEXT NOT NULL,
        api_key TEXT NOT NULL, model_name TEXT NOT NULL, supports_vision INTEGER NOT NULL,
        timeout_seconds INTEGER NOT NULL
    )""")
    conn.execute("""INSERT OR IGNORE INTO llm_config
        VALUES (1,'openai_chat','https://api.deepseek.com/v1','','deepseek-flash',1,45)""")
    conn.execute("""CREATE TABLE IF NOT EXISTS prompt_optimizer_config (
        id INTEGER PRIMARY KEY CHECK(id=1), system_prompt TEXT NOT NULL,
        temperature REAL NOT NULL, updated_at TEXT NOT NULL
    )""")
    conn.execute("INSERT OR IGNORE INTO prompt_optimizer_config VALUES (1,?,?,?)",
                 (DEFAULT_SYSTEM_PROMPT, DEFAULT_TEMPERATURE, now()))


def llm_config(conn: Connection) -> dict:
    row = conn.execute("""SELECT provider_type, base_url, api_key, model_name,
                         supports_vision, timeout_seconds FROM llm_config WHERE id=1""").fetchone()
    return {**dict(row), "supports_vision": bool(row["supports_vision"])}


def optimizer_config(conn: Connection) -> dict:
    row = conn.execute("SELECT system_prompt, temperature, updated_at FROM prompt_optimizer_config WHERE id=1").fetchone()
    return {**dict(row), "default_system_prompt": DEFAULT_SYSTEM_PROMPT}


def resolve_direction(prompt: str, requested: str) -> str:
    if requested != "auto":
        return requested
    text = prompt.casefold()
    # The deliverable wins over background context (e.g. a poster for a showroom).
    if any(x in text for x in ("海报", "图标", "icon", "logo", "标识", "版式", "排版", "折页", "贴纸", "主视觉", "底纹", "poster", "graphic")):
        return "graphic"
    if any(x in text for x in ("空间", "建筑", "展厅", "展台", "展陈", "白模", "展馆", "室内", "快闪", "美陈", "展架", "灯光",
                               "走廊", "文化墙", "长廊", "廊道", "展柜", "中庭", "门头", "展位", "美术馆", "序厅", "立面", "效果图",
                               "exhibition", "interior", "architectur", "pavilion")):
        return "spatial"
    return "graphic"


def optimizer_brief(prompt: str, direction: str, engine: str) -> str:
    language = {"auto": "沿用原句主要语言", "comfy_en": "用英文输出，保留画面内指定文字的原文",
                "commercial_zh": "用简洁中文输出"}[engine]
    constraint = ("只补充和原稿一致的可见细节，保留指定数量、视角、留白、画幅与禁用条件。"
                  "不额外增加限制，原稿未提及文字、人物或标志时，不自行要求无文字、无人或无标志。"
                  "不编造具体色温或文案。同一要求只说一次，局部修改只描述指定变化与需保留的部分。")
    return f"设计方向：{DIRECTION_LABELS[direction]}\n输出要求：{language}。{constraint}\n用户的设计原句：\n{prompt}"


def local_optimization(prompt: str, direction: str, engine: str, has_references: bool) -> str:
    # Without a model we can add design constraints, but cannot reliably translate
    # arbitrary briefs or claim to have interpreted what is in the images.
    text = prompt.casefold()
    english = engine == "comfy_en" or (engine == "auto" and text.isascii())

    def phrase(zh, en):
        return en if english else zh

    if direction == "spatial":
        if any(x in text for x in ("只改", "只把", "替换", "局部改", "仅将", "微调")):
            return prompt.rstrip() + "\n" + phrase(
                "只调整指定部分，匹配周围光向与接触阴影。保留机位、透视、其他陈设和原图边界。",
                "Only edit the indicated area. Match existing light and contact shadows. Preserve the camera, perspective, other objects and frame.")
        details = [phrase("交代主要材质的纹理尺度、拼缝和转角收口。", "Show material grain at a consistent scale, joints and corner details.")]
        if any(term in text for term in ("自然光", "自然天光", "阳光", "日照", "天窗", "月光", "natural light", "daylight", "sunlight")):
            details.append(phrase("沿原定自然光方向表现受光面与背光面的层次。",
                                  "Use the specified natural light direction to distinguish lit and unlit surfaces."))
        elif any(term in text for term in ("夜景", "夜间", "暗场", "霓虹", "night", "neon")):
            details.append(phrase("保留暗部与主照明的亮度反差，控制高光溢出。",
                                  "Retain contrast between the main light and dark areas without clipped highlights."))
        elif not any(term in text for term in ("无灯", "不要灯", "不开灯", "无光", "unlit", "no light")):
            details.append(phrase("区分环境光与重点照明的亮度和色温，控制墙面的明暗过渡。",
                                  "Separate ambient and accent light by brightness and color temperature, with controlled transitions on the walls."))
        if any(term in text for term in ("走廊", "长廊", "廊道", "文化墙")):
            details.append(phrase("保持通道通畅，展板顺着参观方向展开，注意阅读高度与转角视线。",
                                  "Keep the circulation clear and place displays at reading height along the visitor path."))
        elif any(term in text for term in ("白模", "线稿", "保形", "结构不变", "white model", "line drawing")):
            details.append(phrase("沿用原图的构件轮廓、相对位置与透视基准。",
                                  "Retain the source geometry, relative placement and perspective."))
        else:
            details.append(phrase("按设定机位组织前后景，用现有构件形成清楚的尺度参照。",
                                  "Compose depth from the intended viewpoint and use existing elements to establish scale."))
    else:
        icon = any(term in text for term in ("图标", "标志", "徽标", "导视", "标识", "icon", "logo"))
        no_text = any(term in text for term in ("无字", "无文字", "不要文字", "不放文字", "别写字", "不加文字", "不要字", "禁止文字", "不加字", "纯图形", "no text", "text-free"))
        if icon:
            details = [phrase("统一轮廓的粗细和转角，缩小后仍能清楚辨认主体。",
                              "Use consistent contour weights and corners so the icon remains legible at small sizes.")]
        elif no_text:
            details = [phrase("用形状比例和疏密建立视觉主次，保持主体轮廓清楚。",
                              "Establish hierarchy through the scale and density of shapes, keeping the silhouette readable.")]
        else:
            details = [phrase("用一致的对齐线划分版面，以尺度差建立阅读顺序，保留指定文案的拼写。",
                              "Use a consistent alignment grid and scale contrast to set reading order. Preserve any specified copy.")]
        if any(term in text for term in ("单色", "纯黑", "纯白线", "monochrome", "single-color")):
            details.append(phrase("在指定单色内以正负形区分细部。", "Use positive and negative shapes within the specified single color."))
        transparent = any(term in text for term in ("透明底", "透明背景", "alpha", "transparent background"))
        if transparent and not any(term in text for term in ("不透明", "不要透明", "避免透明", "no transparency", "not transparent")):
            details.append(phrase("保留真实 Alpha 透明背景，边缘无底色杂边。",
                                  "Keep a true alpha background with clean, fringe-free edges."))
        elif any(term in text for term in ("满版", "无留白", "铺满", "full bleed", "edge-to-edge")):
            details.append(phrase("保持满版构图，裁切线内保留关键图形。", "Keep a full-bleed composition with key shapes inside the trim line."))
        else:
            details.append(phrase("按主体大小统一边距，保留清楚的负空间。", "Use consistent margins and clear negative space around the subject."))
    if has_references:
        details.append(phrase("遵循参考图中与本次要求一致的视觉要素。", "Retain reference-image details that match the brief."))
    return prompt.rstrip() + "\n" + (" " if english else "").join(details)



def resolve_references(conn: Connection, storage: Path, ids: list[str]) -> list[tuple[Path, str]]:
    result = []
    for asset_id in dict.fromkeys(ids):
        asset = conn.execute("SELECT file_path, mime_type FROM assets WHERE id=?", (asset_id,)).fetchone()
        if not asset:
            raise ApiError(404, "REFERENCE_ASSET_NOT_FOUND", "参考图不存在，请重新选择素材。")
        path = (storage / asset["file_path"]).resolve()
        if not any(path.is_relative_to(storage / folder) for folder in ("uploads", "outputs", "masks")) or not path.is_file():
            raise ApiError(404, "REFERENCE_FILE_NOT_FOUND", "参考图的本地文件不存在，请重新上传。")
        result.append((path, asset["mime_type"]))
    return result


def read_images(files: list[tuple[Path, str]]) -> tuple[ReferenceImage, ...]:
    images = []
    total = 0
    for path, mime in files:
        try:
            if mime in ("image/png", "image/jpeg", "image/webp") and path.stat().st_size <= 2 * 1024 * 1024:
                data = path.read_bytes()
                with Image.open(BytesIO(data)) as image:
                    if image.format not in ("JPEG", "PNG", "WEBP"):
                        raise ValueError("unexpected image format")
                    mime = Image.MIME[image.format]
                    image.verify()
            else:
                # Send a bounded preview for large files and formats such as TIFF;
                # the original stays in project storage at full quality.
                with Image.open(path) as original:
                    original.thumbnail((1536, 1536))
                    image = ImageOps.exif_transpose(original).convert("RGBA")
                    canvas = Image.new("RGB", image.size, "white")
                    canvas.paste(image, mask=image.getchannel("A"))
                    buf = BytesIO()
                    canvas.save(buf, format="JPEG", quality=88)
                    data, mime = buf.getvalue(), "image/jpeg"
        except (OSError, ValueError, SyntaxError, struct.error, Image.DecompressionBombError) as exc:
            raise ApiError(422, "INVALID_REFERENCE_IMAGE", "无法读取参考图，请重新上传。") from exc
        total += len(data)
        # Leave room for base64, the prompt and the JSON envelope (Gemini inline request limit).
        if total > 14 * 1024 * 1024:
            raise ApiError(413, "REFERENCES_TOO_LARGE", "参考图总量过大，请压缩或减少参考图。")
        images.append(ReferenceImage(mime, data))
    return tuple(images)
