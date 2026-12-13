import type { Task, Template } from '../types.ts'
export const FREE = 'free_create'
export const CONCEPT = 'concept_generate'
export const WHITE = 'white_model_render'
export const GRAPHIC = 'graphic_asset_icon'
export const REFINE = 'image_refine_inpaint'
export const workflows = [
  {
    id: CONCEPT,
    name: '概念灵感',
    short: '概念灵感',
    detail: '用文字或参考图，探索空间与视觉的不同构想。',
    cover: '/hub/ribbon.jpg',
    sample:
      '清水混凝土美术馆内，巨幅朱橙色半透明丝线装置在天光下盘旋垂落，远处两个人物作为尺度参照，弧线与冷灰色墙体形成对比，广角建筑摄影。',
    placeholder: '描述想探索的空间、造型或主视觉，也可以添加一张参考图…',
  },
  {
    id: WHITE,
    name: '白模转效果图',
    short: '白模渲染',
    detail: '沿用白模或线稿的结构，赋予空间材质与光影。',
    cover: '/templates/tool_white_model.jpg',
    sample:
      '保留白模透视、展台体量与动线。用温润的原木格栅、浅米色微水泥墙面和 4000K 轨道洗墙灯营造安静的展览空间。',
    placeholder: '描述饰面、灯光和空间氛围，说明需要保留的结构…',
  },
  {
    id: GRAPHIC,
    name: '透明底素材',
    short: '素材与图标',
    detail: '生成独立的图标、图形与透明底视觉元素。',
    cover: '/templates/tool_transparent_assets.png',
    sample: '包豪斯几何线条风格的展馆入口导览图标，等粗轮廓，统一转角，黑色单色图形，透明底，四周留白。',
    placeholder: '描述主体、造型、线条与配色，如半透明磨砂玻璃导览图标…',
  },
  {
    id: REFINE,
    name: '改图与放大',
    short: '改图与放大',
    detail: '按指令修改画面细节，或将原图放大至 2K / 4K。',
    cover: '/templates/tool_refine.png',
    sample: '将主展台的台面替换为浅色洞石，优化背板的暖白洗墙光，保持镜头透视、人物与其余展陈元素不变。',
    placeholder: '说明要改的区域、替换内容和需要保留的部分…',
  },
]
export const workflow = (key: string) => workflows.find((w) => w.id === key)
const standardNames: Record<string, string> = {
  [WHITE]: '白模转效果图',
  [CONCEPT]: '概念灵感生成',
  [GRAPHIC]: '平面素材与 Icon 生成',
  [REFINE]: '效果图优化与局部调整',
}
export const workflowName = (key: string, templates: Template[] = []) => {
  if (key === FREE) return '自由创作'
  const tpl = templates.find((t) => t.id === key)
  if (tpl && (tpl.custom_form || tpl.name !== standardNames[key])) return tpl.name
  return workflow(key)?.name ?? tpl?.name ?? (key.startsWith('flow_') ? '团队工作流' : key)
}
export const workflowCover = (t: Template) =>
  t.cover_url ||
  workflow(t.id)?.cover ||
  (t.category === 'graphic' ? '/studio/academic_poster.jpg' : '/templates/tool_white_model.jpg')
export const titleForTask = (task: Task) =>
  task.workflow_name ||
  (task.inputs.mode === 'upscale'
    ? '高清放大'
    : task.inputs.mode === 'inpaint'
      ? '局部涂抹'
      : workflowName(task.template_id))
export const primaryCode: Record<string, string> = {
  [WHITE]: 'WF3A',
  [CONCEPT]: 'WF1',
  [REFINE]: 'WF4A',
  [GRAPHIC]: 'WF2',
}
export const branchNames: Record<string, string> = {
  WF1: '文生概念图',
  WF1B: '参考图重绘',
  WF2: '透明底素材',
  WF3A: 'Nano Banana',
  WF3B: 'Depth + Redux',
  WF4A: '局部指令改图',
  WF4B: '高清放大',
}
