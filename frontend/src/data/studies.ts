import type { CatalogTemplateItem } from './templateCatalog.ts'
import { blank, BASE, STYLE, type Draft } from '../studio/form.ts'
import { CONCEPT, GRAPHIC, WHITE, REFINE, workflowName } from '../studio/workflows.ts'

const studies: Record<string, [string, string]> = {
  white_model_tech_hall: [
    '16:9',
    '以白模为构图依据，锁定顶面高度、展柜尺寸和原有动线。顶棚改为深灰哑光金属，主展墙嵌入深蓝色互动屏，细线型冷白灯带沿结构折转。地面只有轻微反射，保留暗部细节。',
  ],
  white_model_gallery: [
    '16:10',
    '保留美术馆白模的挑空、洞口和透视。细密木板纹清水混凝土墙，细磨浅灰地面。天窗经磨砂玻璃均匀漫射，雕塑区留白，人物比例真实。建筑摄影，垂直线保持平行。',
  ],
  white_model_popup_store: [
    '4:3',
    '沿用商场快闪店白模的展台结构与开口，主陈列台为暖白矿物漆面，边缘嵌香槟色铝条。暖橙色重点灯照亮主推产品，周围商场亮度低一档。人视点，明确入口和收银位置。',
  ],
  white_model_cultural_center: [
    '16:9',
    '保持展馆白模的尺度与空间关系。用浅色橡木格栅建立参观节奏，青石板错缝铺地，背光宣纸灯箱嵌在转折处，映出手工纸纤维。画面温润，细节集中在连接和收口。',
  ],
  luxury_flagship_interior: [
    '16:10',
    '轻奢零售旗舰店室内，弧形洞石中岛柜与拉丝香槟金壁龛相对，陈列少量同系列器物。天花漫射暖白光配合窄角射灯，凸显石材孔洞与金属边缘。人眼高度，三分之二侧视，入口清晰。',
  ],
  immersive_projection_room: [
    '16:9',
    '沉浸式多折幕数字艺术厅，深色空间被连续的雪山和云雾投影包围，画面跨折角无缝衔接。抛光黑地面映出倒影，两位观众提供尺度，控制蓝色高光，保留空间边界与空气透视。',
  ],
  nordic_art_museum: [
    '4:3',
    '北欧当代艺术馆中庭，条形天窗引入柔和自然光，浅灰现浇地面与白色大台阶。仅放置一件深色金属雕塑，宽阔留白，低饱和，正面平视建筑摄影，表现行人和挑空的尺度关系。',
  ],
  zen_teahouse_pavilion: [
    '16:10',
    '竹木茶亭内景，夯土肌理墙体、低矮胡桃木茶席与透光格栅顶面。横向景窗框住一片浅色枯山水，午后光在地面形成细密树影，近景茶器有自然使用痕迹，远近层次清楚。',
  ],
  fashion_atrium_popup: [
    '16:9',
    '挑高商场中庭内约 60 平方米的时装快闪空间。一个明亮朱红色弧形门框作为视觉中心，四周以半透明板材和移动展架围合，双向开放入口。略高机位展示陈列、停留点和通行路径。',
  ],
  lighting_mood_relight: [
    '16:9',
    '保留原展厅镜头、墙面分缝和展品位置。将轨道射灯调至四千开尔文，优化光束角与洗墙距离，让光面从中心向两侧自然衰减。避免过曝光斑与镜面眩光，展品比环境亮一档。',
  ],
  material_swap_wood_stone: [
    '16:9',
    '保持原图几何与透视。主展台改为横切米白洞石，背板改为顺直纹理的深胡桃木，交界处用窄拉丝铝板收口。对照原空间光向重建接触阴影，保留其余陈设和色彩。',
  ],
  crowd_scale_insertion: [
    '16:10',
    '在原展厅中加入三位观众，一人在展柜前驻足，两人沿通道自然经过。根据地平线校准身高和视距，鞋底有接触阴影，经过者轻微运动虚化，避免遮挡主要展品。保持建筑与灯光不变。',
  ],
  night_facade_lighting: [
    '16:9',
    '保持原建筑轮廓、玻璃分格和拍摄角度，将时间调整至日落后蓝调时刻。入口暖白内透光，立面采用窄幅线性擦墙照明，水面映出零散暖色反光，天空和暗部保留纹理。',
  ],
  parametric_pavilion_form: [
    '4:3',
    '研究一组可步入的白色曲面展架。重复的薄片肋骨从入口逐渐抬高并扭转，形成可见的光影间隙。支点落在地面，节点逻辑清晰。中性灰展厅内的白色实体模型摄影，斜前方人视点。',
  ],
  sculptural_display_plinth: [
    '1:1',
    '三座高度不同的雕塑底座组合。磨砂石膏圆柱与半透明烟灰色亚克力折板相接，顶部有水平陈列面，表面接缝清晰。浅灰无缝背景，右上方柔光，强调器物与底座的比例。',
  ],
  curved_reception_desk: [
    '16:10',
    '科技馆序厅的弧形接待台，从平滑白色实体过渡到局部悬挑，内凹接缝一条柔和灯槽。橡木工作面，面向访客的一侧设较低的服务区。正侧视角，展示转角、踢脚与地面接触。',
  ],
  modular_metal_rack: [
    '4:3',
    '工业感快闪货架，以阳极氧化铝型材、十字连接件与穿孔板组成统一模数。半透明蓝色搁板与银灰框架对比，展示端部连接与可拆卸层板。等距产品视图，浅灰地面柔和阴影。',
  ],
  organic_ceiling_installation: [
    '3:4',
    '商业中庭上方悬挂薄纱装置，半透明织物从上层廊道向中心聚合，悬索与固定点清晰可见。暖橙色与自然白交叠，天窗逆光使织物边缘透亮。地面仰视，保留观众和多层廊道作为尺度。',
  ],
  landscape_viewing_pavilion: [
    '16:9',
    '滨水公园中的观景廊架，连续白色折板形成高低不同的框景开口。木色长凳与缓坡步道相连，水面低反光，晨雾中的树林作为远景。平视广角，突出廊架节奏与行人尺度。',
  ],
  wayfinding_signage_set: [
    '4:3',
    '展馆导视系统提案，一组落地立牌、墙面楼层索引和吊挂指示牌，采用同一箭头、数字与图标网格。炭黑铝板与白色丝印，橙色作为路线识别色。正面并列展示，留出统一的中英文字区。',
  ],
  glassmorphism_3d_icon: [
    '1:1',
    '单个磨砂玻璃立体图标，使用两个互锁的圆角几何体表达连接。深蓝透明体与冰蓝内芯，厚度真实，边缘有小范围折射高光。正交等距视角，完整轮廓，透明背景，四周等距留白。',
  ],
  museum_pictogram_glyph: [
    '1:1',
    '在统一网格中绘制展厅、洗手间、无障碍通道和文创商店四枚导视图标。黑白单色，统一端点、笔画粗细和圆角半径，视觉重心等高。透明背景，两行两列等距排列，无文字、阴影或渐变。',
  ],
  cultural_ip_badge: [
    '1:1',
    '以当地骑楼拱券和传统窗棂为母题，设计一枚文旅纪念徽章。用连续几何线条构成圆形边框，中央建筑剪影清楚。深墨绿与米白珐琅、低光泽黄铜包边，正面产品照，透明背景。',
  ],
  wall_layout_material: [
    '16:9',
    '科技展墙正立面版式，十二栏网格，左侧留出主题标题与短引言区，中部一张横向结构图，右侧三列数据与小图注。冷白底，深灰文字层次，单一钴蓝标注线，明确上下边距和阅读顺序。',
  ],
  museum_timeline_wall: [
    '16:9',
    '博物馆历史时间轴长展板，正面平面稿。贯穿全幅的细线连接五个年代节点，主年份放大，黑白档案照片以疏密变化分组，局部红色标记强调转折。正文区域留白，层级从左到右清晰。',
  ],
  swiss_grid_poster: [
    '3:4',
    '瑞士国际主义风格展览海报，竖版，六栏网格。纸白底，偏左的大号黑色无衬线标题“构成”，朱红圆形在右下出血。标题与小字号日期分处两条基线，保留足够负空间，正面印刷稿。',
  ],
  exhibition_key_visual: [
    '16:9',
    '建筑设计展主视觉，银色折叠平面围绕深蓝色核心悬浮，形成有方向性的空间轨迹。主体集中在画幅右侧，左侧大面积留作标题与日期，中心区域可裁成竖版邀请函。背景纯净，色阶细腻。',
  ],
  tourism_guide_map: [
    '3:4',
    '文旅街区导览折页，三等分竖向网格，等轴测地图中以五个简化建筑地标串联步行路线。松绿、陶土红、暖灰配色，连续实线标明推荐路线，右下角留图例和索引区，避免立体样机背景。',
  ],
  parametric_decor_graphic: [
    '16:9',
    '细密的平行线穿过画面，在右侧沿正弦曲面起伏，间距随曲率渐变，左侧逐渐疏开。冷黑底与银白线条，线宽稳定，边缘干净，适合作为横向展墙分隔图形，纯平面输出。',
  ],
  kinetic_gradient_mesh: [
    '16:9',
    '科技发布会横屏背景，钴蓝与冰青在暗色底上自然渐变，光束经过透明曲面形成柔和折射。画面右下较亮，左上保留平静的标题区，细腻连续色阶，无文字和颗粒噪点。',
  ],
  minimal_bauhaus_pattern: [
    '1:1',
    '方形连续图案，以圆、半圆、矩形和四分之一圆构成 6 × 6 网格。砖红、群青、芥末黄与暖白纯色块，黑线只作少量强调，边缘可连续拼接，适合丝网印刷，无阴影。',
  ],
  oriental_ink_texture: [
    '16:9',
    '当代水墨山水展墙底图，下方三分之一为层叠远山剪影，墨色从近到远淡化。暖白宣纸可见纤维，少量哑金颗粒集中在山脊，左上大面积留白，平面纹理，不添加文字或印章。',
  ],
  popup_vm_decor: [
    '4:3',
    '潮流零售快闪店的一组视觉物料，吊旗、圆形地贴、折页与立体字牌共用斜切几何图形。明橙配冷灰，不同尺寸遵循统一边距。用正面和轻微轴测组合排版，表现布料、覆膜和金属的材质差异。',
  ],
  atrium_hanging_banner: [
    '3:4',
    '购物中心挑高中庭，三幅纵向吊旗沿扶梯错落悬挂。高对比色带延展到包柱和栏杆玻璃贴，图形跨幅连贯，远处可辨方向。保留安装杆、垂坠褶皱与玻璃反射，真实人视角。',
  ],
  conference_checkin_wall: [
    '16:9',
    '科技论坛入口签到合影墙，横向主背景配两侧半透明灯箱，台前一组立体字形。钴蓝版面以细白网格和银色折面为母题，主标题留在站立人群上方，正面视角，展示地台边缘与照明效果。',
  ],
  festival_photo_spot: [
    '4:3',
    '文旅节庆户外打卡装置，以半透明彩色板材做出几道拱形拍照框，搭配两张彩色雕塑坐凳。朱红、明黄、湖蓝相间，图形延展为步道指示牌，午后自然光，保留人物活动空间。',
  ],
  white_model_render: [
    '16:10',
    '保留白模中岛、侧墙和顶部挑空的位置。米白微水泥墙，细直纹橡木展柜与透光格栅，轨道灯照亮展品，整体偏暖但不过黄，材质交接处有清楚的收口。',
  ],
  concept_generate: [
    '16:10',
    '未来科技展厅入口，白色弧形展墙连成一体，两侧嵌入蓝色互动大屏。浅灰水磨石地面有柔和的倒影，天花灯带沿着动线延伸，平视广角，通透克制。',
  ],
  graphic_asset_icon: [
    '1:1',
    '展馆导览用的入口、咨询、休息和出口四个图标。包豪斯几何风格，圆和直线组合，用红、蓝、绿和橙色块区分不同功能。两行两列，外框齐整，四周留白，透明背景，无文字。',
  ],
  image_refine_inpaint: [
    '16:10',
    '保留展台的尺寸、台面触控屏和镜头角度。只把台身改成暖白色圆角烤漆面，台底内退一圈，加柔和的暗藏灯带，保留原有墙面、地面和其他展品。',
  ],
  cultural_corridor: [
    '16:10',
    '校园人文走廊，沿右侧长墙依次展示老照片、校友故事和校史时间轴，米色墙面配浅橡木边框和小块深红色年代标识。顶面连续洗墙光，走廊尽头有自然光，两位学生驻足阅读，平视看向远处，通道宽敞。',
  ],
  science_showroom: [
    '16:10',
    '根据参考图的环形层次设计一座未来科技馆序厅。深蓝哑光顶面，几圈细薄发光圆环围绕中央交互沙盘，远处弧形屏显示浅蓝数据图形，地面反射很轻。人眼高度，画面中留一两位参观者。',
  ],
  academic_poster: [
    '3:4',
    '做一张竖版学术论坛海报的排版底稿。白底，黑色大标题“城市与材料”放在左上，右侧点缀一块钴蓝色建筑线稿，下半部分用三栏网格留出讲者、时间和地点的位置。细线分栏，留白多，不做样机，不编造正文。',
  ],
}

type Illustration = { key: typeof BASE | typeof STYLE; label: string; url: string }
const originals: Record<string, string> = {
  white_model_render: 'hall-sample',
  white_model_tech_hall: 'hall-sample',
  white_model_gallery: 'gallery-base',
  white_model_popup_store: 'popup-sample',
  white_model_cultural_center: 'hall-sample',
  image_refine_inpaint: 'table-base',
  lighting_mood_relight: 'lights-base',
  material_swap_wood_stone: 'wood-base',
  crowd_scale_insertion: 'audience-base',
  night_facade_lighting: 'facade-base',
}
const graphicStyle: Record<string, string> = {
  graphic_asset_icon: '扁平 Icon',
  glassmorphism_3d_icon: '3D 渲染',
  museum_pictogram_glyph: '极简线条',
  cultural_ip_badge: '3D 渲染',
}
const guided: Record<string, number> = {
  science_showroom: 0.55,
  parametric_pavilion_form: 0.65,
  organic_ceiling_installation: 0.7,
  immersive_projection_room: 0.6,
}
export function examples(item: CatalogTemplateItem): Illustration[] {
  const pictures: Illustration[] = []
  const id = item.id
  const white = item.backendTemplateId === WHITE
  if (originals[id])
    pictures.push({ key: BASE, label: white ? '白模' : '待改原图', url: '/studio/' + originals[id] + '.jpg' })
  if (white || guided[id])
    pictures.push({
      key: STYLE,
      label: white ? '风格参考' : '构图参考',
      url:
        id === WHITE
          ? '/studio/warm-sample.jpg'
          : id === 'white_model_tech_hall'
            ? '/studio/cool-sample.jpg'
            : item.coverUrl,
    })
  return pictures
}
export function studyDraft(item: CatalogTemplateItem, assets: Partial<Record<string, string>> = {}): Draft {
  const [ratio, prompt] = studies[item.id]
  const template = item.backendTemplateId
  const draft: Draft = {
    ...blank(template),
    model: item.modelId || '',
    name: item.name,
    cover: item.coverUrl,
    direction: item.direction,
    values: { prompt },
    presetId: item.id,
  }
  const v = draft.values
  for (const pic of examples(item)) if (assets[pic.key]) v[pic.key] = assets[pic.key]
  if (template === WHITE) {
    if (item.id === 'white_model_gallery') Object.assign(v, { engine: 'opensource', style_weight: 0.85 })
    else if (item.id === 'white_model_cultural_center')
      Object.assign(v, { engine: 'opensource', style_weight: 0.95 })
    else Object.assign(v, { engine: 'commercial', resolution: '2k' })
  } else if (template === GRAPHIC) Object.assign(v, { style: graphicStyle[item.id], aspect_ratio: '1:1' })
  else if (template === REFINE) v.mode = 'edit'
  else if (template === CONCEPT) {
    if (v[STYLE]) v.denoise = guided[item.id]
    else
      Object.assign(v, {
        aspect_ratio: ['3:4', '9:16', '1:1'].includes(ratio) ? ratio : '16:10',
        batch_size: 1,
      })
  } else Object.assign(v, { aspect_ratio: ratio, resolution: '2K', batch_size: 1 })
  return draft
}
export function presetRoute(item: CatalogTemplateItem) {
  return item.modelId === 'cli_codex'
    ? '本机 GPT'
    : item.modelId === 'cli_antigravity'
      ? '本机 Gemini'
      : workflowName(item.backendTemplateId)
}
export function inputHint(item: CatalogTemplateItem) {
  if (item.backendTemplateId === WHITE) return '白模 + 风格图'
  if (item.backendTemplateId === REFINE) return '原图'
  if (item.backendTemplateId === GRAPHIC) return '透明 PNG'
  if (guided[item.id]) return '带构图参考'
  return '文字起稿'
}
