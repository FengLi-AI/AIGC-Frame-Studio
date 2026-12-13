import type { UiField, Template, NodeFieldMapping } from '../types.ts'

type Value = string | number | boolean
type GraphNode = { class_type: string; inputs: Record<string, unknown>; _meta?: { title?: string } }
export type Graph = Record<string, GraphNode>
export type FlowField = UiField & NodeFieldMapping & { visible: boolean }
export type WorkflowSpec = {
  name: string
  description: string
  category: Template['category']
  cover_url: string
  execution_mode: 'runninghub_workflow' | 'runninghub_webapp' | 'comfyui' | 'preserve'
  target: string
  revision: number
  fields: FlowField[]
  graph: Graph
  output_node: string
}
export const emptySpec = (): WorkflowSpec => ({
  name: '',
  category: 'spatial',
  description: '',
  cover_url: '',
  execution_mode: 'runninghub_workflow',
  target: '',
  revision: 0,
  fields: [],
  graph: {},
  output_node: '',
})
export const fieldTypes: Record<UiField['type'], string> = {
  textarea: '多行文本',
  text: '短文本',
  image: '图片上传',
  mask: '涂抹遮罩',
  number: '数值输入',
  slider: '滑块',
  select: '下拉选择',
  toggle: '开关',
}
export const localComfy = 'http://127.0.0.1:8188'
export const sourceLabel = (mode: WorkflowSpec['execution_mode']) =>
  mode === 'comfyui' ? '服务地址' : mode === 'runninghub_webapp' ? '应用 ID' : '工作流 ID'
const reserved = new Set(['constructor', 'prototype', '__proto__', 'valueOf', 'hasOwnProperty', 'toString'])
const risky = /(api[_ -]?key|secret|access[_ -]?token|password|authorization|bearer |sk-[a-z0-9_-]{14,})/i
const plain = (obj: unknown): obj is Record<string, unknown> =>
  !!obj && typeof obj === 'object' && !Array.isArray(obj)
export function parseGraph(text: string): Graph {
  if (new Blob([text]).size > 2_000_000) throw new Error('文件超过 2 MB，请移除无关节点后重新导出。')
  let raw: unknown
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('无法解析 JSON，请检查引号、逗号和文件是否完整。')
  }
  if (plain(raw) && plain(raw.prompt) && !raw.prompt.class_type) raw = raw.prompt
  if (!plain(raw) || !Object.keys(raw).length || Array.isArray(raw.nodes) || raw.links)
    throw new Error('这是画布文件或空文件。请在 ComfyUI 或 RunningHub 中使用「导出工作流 API」再导入。')
  if (Object.keys(raw).length > 2000) throw new Error('最多导入 2000 个节点。')
  if (risky.test(JSON.stringify(raw))) throw new Error('工作流疑似包含密钥，请移除敏感字段，再重新导入。')
  const graph: Graph = {}
  for (const [id, n] of Object.entries(raw)) {
    if (
      !/^[a-zA-Z0-9_:.~-]{1,128}$/.test(id) ||
      reserved.has(id) ||
      !plain(n) ||
      !plain(n.inputs) ||
      typeof n.class_type !== 'string' ||
      !n.class_type
    )
      throw new Error('每个节点都需要编号、class_type 和 inputs。请使用 API 格式的 JSON。')
    const title = plain(n._meta) && typeof n._meta.title === 'string' ? n._meta.title : ''
    for (const [key, value] of Object.entries(n.inputs)) {
      if (reserved.has(key)) throw new Error('节点中包含不支持的字段。')
      if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('节点中包含无效数值。')
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        typeof value[0] === 'string' &&
        typeof value[1] === 'number' &&
        !Object.prototype.hasOwnProperty.call(raw, value[0])
      )
        throw new Error('节点 ' + id + ' 的连线缺失，请检查源工作流。')
    }
    graph[id] = { class_type: n.class_type, inputs: n.inputs, ...(title ? { _meta: { title } } : {}) }
  }
  return graph
}
export type Slot = NodeFieldMapping & { value: Value; className: string; title: string }
export function slotsFor(graph: Graph): Slot[] {
  const slots: Slot[] = []
  for (const [nodeId, n] of Object.entries(graph)) {
    for (const [fieldName, value] of Object.entries(n.inputs)) {
      if (typeof value !== 'string' && typeof value !== 'boolean' && typeof value !== 'number') continue
      slots.push({ nodeId, fieldName, value, className: n.class_type, title: n._meta?.title || n.class_type })
    }
  }
  return slots
}
export function targets(field: NodeFieldMapping, slot: NodeFieldMapping) {
  return field.nodeId === slot.nodeId && field.fieldName === slot.fieldName
}
export function unusedKey(fields: FlowField[], proposed: string): string {
  const names = new Set(fields.map((f) => f.key))
  const suffix = '_asset_id'
  if (proposed === 'base_image_asset_id' && names.has(proposed) && !names.has('style_image_asset_id'))
    return 'style_image_asset_id'
  if (!names.has(proposed)) return proposed
  for (let i = 2; ; i++) {
    const key = proposed.endsWith(suffix) ? 'picture_' + i + suffix : proposed + '_' + i
    if (!names.has(key)) return key
  }
}
const hints: Record<string, string> = {
  text: '画面描述',
  prompt: '画面描述',
  negative_prompt: '反向提示词',
  width: '宽度',
  height: '高度',
  image: '底图',
  denoise: '重绘幅度',
  seed: '随机种子',
  noise_seed: '噪声种子',
  steps: '采样步数',
  cfg: '提示词引导',
  crop: '裁切方式',
  upscale_method: '采样方式',
  sampler_name: '采样器',
  scheduler: '调度方式',
  batch_size: '生成张数',
  strength: '强度',
  filename_prefix: '保存前缀',
}
export function newField(fields: FlowField[], slot?: Slot): FlowField {
  const nodeId = slot?.nodeId || '',
    fieldName = slot?.fieldName || ''
  const value = slot?.value
  const picture =
    typeof value === 'string' && (fieldName === 'image' || /LoadImage/i.test(slot?.className || ''))
  const isPrompt =
    (!slot || /^(prompt|text|positive|positive_prompt)$/.test(fieldName)) &&
    !/negative|反向|负向/i.test(slot?.title || '') &&
    !fields.some((f) => f.key === 'prompt')
  const key = unusedKey(
    fields,
    picture
      ? 'base_image_asset_id'
      : isPrompt
        ? 'prompt'
        : fieldName === 'batch_size'
          ? 'batch_size'
          : ['width', 'height', 'steps', 'denoise', 'seed', 'noise_seed', 'cfg'].includes(fieldName)
            ? fieldName
            : 'param_' + (fieldName.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 46) || String(fields.length + 1)),
  )
  const label = picture
    ? key === 'base_image_asset_id'
      ? '原图'
      : key === 'style_image_asset_id'
        ? '风格参考图'
        : '参考图 ' + (fields.filter((f) => f.type === 'image').length + 1)
    : isPrompt
      ? '画面描述'
      : !slot
        ? '新参数'
        : /negative|反向|负向/i.test(slot.title) && fieldName === 'text'
          ? '反向提示词'
          : fieldName === 'text'
            ? slot.title.slice(0, 60)
            : (hints[fieldName] || fieldName).slice(0, 60)
  let field: FlowField = { key, label, type: 'text', nodeId, fieldName, required: true, visible: true }
  if (picture) return { ...field, type: 'image' }
  if (typeof value === 'boolean') return { ...field, type: 'toggle', default: value }
  if (typeof value === 'number') {
    if (key === 'batch_size') return { ...field, type: 'number', min: 1, max: 4, step: 1, default: 1 }
    if (['denoise', 'strength'].includes(fieldName) && value >= 0 && value <= 1)
      return { ...field, type: 'slider', min: 0, max: 1, step: 0.01, default: value }
    return {
      ...field,
      type: 'number',
      step: Number.isInteger(value) ? 1 : undefined,
      default: Math.abs(value) > Number.MAX_SAFE_INTEGER ? 0 : value,
    }
  }
  field = { ...field, default: value || undefined }
  return isPrompt || fieldName === 'text' || (value || '').length > 80
    ? { ...field, type: 'textarea' }
    : field
}
export function resizeExample(graph: Graph): WorkflowSpec {
  const data = emptySpec()
  data.graph = graph
  data.name = '展板尺寸适配'
  data.description = '上传原图，按交付尺寸调整宽高并选择裁切方式。'
  data.category = 'graphic'
  data.cover_url = '/templates/tool_refine.png'
  data.execution_mode = 'comfyui'
  data.target = localComfy
  data.output_node = '3'
  for (const slot of slotsFor(graph)) {
    if (slot.nodeId === '3') continue
    const f = newField(data.fields, slot)
    if (slot.fieldName === 'upscale_method') Object.assign(f, { visible: false })
    if (slot.fieldName === 'crop')
      Object.assign(f, {
        type: 'select',
        options: ['center', 'disabled'],
        option_labels: { center: '居中裁切', disabled: '不裁切' },
      })
    if (['width', 'height'].includes(slot.fieldName)) Object.assign(f, { min: 64, max: 4096, step: 1 })
    data.fields.push(f)
  }
  return data
}

export function setControl(current: FlowField, type: UiField['type'], others: FlowField[]): FlowField {
  const { label, nodeId, fieldName, required } = current
  const base = { label, nodeId, fieldName, required, type, visible: current.visible }
  const key =
    current.key.endsWith('_asset_id') ||
    current.key === 'batch_size' ||
    (current.key === 'prompt' && !['text', 'textarea'].includes(type))
      ? unusedKey(others, 'param_' + (others.length + 1))
      : current.key
  if (type === 'image' || type === 'mask')
    return {
      ...base,
      key: type === 'mask' ? 'mask_image_asset_id' : unusedKey(others, 'base_image_asset_id'),
      visible: true,
    }
  if (type === 'toggle') return { ...base, key, default: false }
  if (type === 'select')
    return { ...base, key, default: String(current.default ?? ''), options: [String(current.default ?? '')] }
  if (type === 'number' || type === 'slider') {
    const n = Number(current.default) || 0
    return {
      ...base,
      key,
      default: n,
      min: type === 'slider' ? Math.min(0, n) : undefined,
      max: type === 'slider' ? Math.max(1, n) : undefined,
      step: type === 'slider' ? 0.01 : 1,
    }
  }
  return { ...base, key, default: String(current.default ?? '') }
}
export function validateForm(data: WorkflowSpec): WorkflowSpec {
  if (!data.name.trim()) throw new Error('请填写工作流名称。')
  const direct = data.execution_mode === 'comfyui'
  if (data.execution_mode === 'preserve')
    return { ...data, target: '', graph: {}, fields: [], output_node: '' }
  if (!data.target.trim()) throw new Error('请填写' + sourceLabel(data.execution_mode) + '。')
  if (direct && !Object.keys(data.graph).length) throw new Error('请导入 ComfyUI 的 API 格式工作流。')
  if (!data.fields.some((f) => f.visible)) throw new Error('请至少开放一个设计师参数。')
  const keys = new Set<string>(),
    bound = new Set<string>()
  const fields = data.fields.map((field, i) => {
    const f = {
      ...field,
      label: field.label.trim(),
      key: field.key.trim(),
      nodeId: field.nodeId.trim(),
      fieldName: field.fieldName.trim(),
    }
    const msg = (str: string) => new Error('第 ' + (i + 1) + ' 项「' + (f.label || '未命名参数') + '」' + str)
    if (!f.label || !f.key || !f.nodeId || !f.fieldName) throw msg('缺少名称、标识、节点 ID 或输入名。')
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(f.key) || reserved.has(f.key))
      throw msg('字段标识应以字母开头，可使用字母、数字和下划线。')
    const pair = JSON.stringify([f.nodeId, f.fieldName])
    if (keys.has(f.key) || bound.has(pair)) throw msg('重复使用了字段标识或节点输入。')
    if (f.key === 'prompt' && !['textarea', 'text'].includes(f.type)) throw msg('主提示词需要文本控件。')
    if (f.type === 'mask' && !data.fields.some((f) => f.key === 'base_image_asset_id'))
      throw msg('需要一项原图。')
    if (direct) {
      const value = data.graph[f.nodeId]?.inputs?.[f.fieldName]
      if (value == null || typeof value === 'object') throw msg('输入不存在或属于节点连线。')
    }
    if (f.type === 'select') {
      f.options = f.options?.map((o) => o.trim()).filter(Boolean) || []
      if (!f.options.length || new Set(f.options).size !== f.options.length) throw msg('请填写不重复的选项。')
      if (typeof f.default !== 'string' || !f.options.includes(f.default)) throw msg('请从选项中指定默认值。')
    }
    if (f.type === 'slider' && (f.min == null || f.max == null || !f.step))
      throw msg('需要设置最小值、最大值与步长。')
    if ((!f.visible || ['slider', 'toggle'].includes(f.type)) && f.default == null)
      throw msg('需要一个默认值。')
    keys.add(f.key)
    bound.add(pair)
    return f
  })
  return {
    ...data,
    fields,
    graph: direct ? data.graph : {},
    output_node: direct ? data.output_node : '',
    target: data.target.trim(),
  }
}
