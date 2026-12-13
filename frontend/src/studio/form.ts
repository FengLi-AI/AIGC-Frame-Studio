import type { CopiedRef, Inputs, TaskRequest } from '../api.ts'
import type {
  Asset,
  CliProviderStatus,
  ModelEndpoint,
  SettingsInfo,
  Task,
  Template,
  UiField,
  VaultDirection,
} from '../types.ts'
import { FREE, WHITE, CONCEPT, GRAPHIC, REFINE, primaryCode } from './workflows.ts'
import { uid } from '../core/util.ts'

export type Draft = {
  template: string
  model: string
  values: Inputs
  direction: VaultDirection | 'auto'
  name?: string
  cover?: string
  source?: string
  label?: string
  presetId?: string
  undo?: string
}
export type Recipe = {
  template?: string | null
  model?: string | null
  prompt?: string | null
  params?: Inputs
  refs?: CopiedRef[]
  name?: string
  cover?: string
  direction?: VaultDirection
}
export const blank = (template = FREE): Draft => ({ template, model: '', direction: 'auto', values: {} })
export const raw = (value: unknown) => (value == null ? '' : String(value))
export const isImage = (f: UiField) => f.type === 'image' || f.type === 'mask'
export const BASE = 'base_image_asset_id',
  STYLE = 'style_image_asset_id',
  MASK = 'mask_image_asset_id',
  REFS = 'reference_image_asset_ids'
const freeFields: UiField[] = [
  { key: 'prompt', type: 'textarea', label: '画面描述', required: true },
  {
    key: 'aspect_ratio',
    type: 'select',
    label: '画幅比例',
    options: ['1:1', '4:3', '3:4', '16:9', '9:16', '16:10'],
    default: '16:9',
  },
  { key: 'resolution', type: 'select', label: '清晰度', options: ['1K', '2K', '4K'], default: '2K' },
  { key: 'batch_size', type: 'number', label: '生成张数', min: 1, max: 4, step: 1, default: 1 },
]
const brushField: UiField = {
  key: MASK,
  type: 'mask',
  label: '涂抹遮罩',
  required_if: { mode: 'inpaint' },
  visible_if: { mode: 'inpaint' },
}
// A custom RunningHub binding accepts only fields with a declared node.
// Image slots also accept their short names or the ordered list binding.
export function customHub(draft: Draft, tpl?: Template): tpl is Template {
  return !!tpl && !draft.model && !tpl.builtin_routing && tpl.execution_mode.startsWith('runninghub')
}
function mapped(tpl: Template, f: UiField) {
  const map = tpl.field_mappings
  return !!(
    map[f.key] ||
    (isImage(f) && map[f.key.replace(/_asset_id$/, '')]) ||
    (f.type === 'image' && map[REFS])
  )
}
export function fieldsFor(draft: Draft, tpl?: Template) {
  const mask = draft.values.mode === 'inpaint'
  if (draft.template === FREE)
    return mask
      ? [{ key: BASE, type: 'image', label: '原图', required: true } as UiField, brushField, ...freeFields]
      : freeFields
  let fields = tpl?.ui_schema.fields ?? []
  if (tpl?.custom_form) return fields
  if (!tpl?.builtin_routing) {
    if (!customHub(draft, tpl) || !Object.keys(tpl.field_mappings).length) return fields
    return fields.filter(
      (f) =>
        f.required ||
        mapped(tpl, f) ||
        fields.some((child) => child.visible_if?.[f.key] !== undefined && mapped(tpl, child)) ||
        (f.type === 'mask' && mask),
    )
  }
  if (draft.template === REFINE) {
    fields = fields.map((f) => {
      if (f.key === 'mode')
        return {
          ...f,
          options: draft.model ? ['edit', 'inpaint', 'global'] : ['edit', 'upscale', 'inpaint'],
          option_labels: { ...f.option_labels, inpaint: '涂抹重绘', global: '全局优化' },
        }
      if (f.key === 'prompt' && (mask || draft.values.mode === 'global'))
        return { ...f, visible_if: undefined, required: mask }
      return f
    })
    if (!fields.some((f) => f.type === 'mask')) fields = [...fields, brushField]
  }
  if (draft.model) {
    // Explicit model endpoints do not accept ComfyUI-only parameters.
    fields = fields.filter(
      (f) =>
        !['engine', 'resolution', 'new_resolution', 'denoise', 'style_weight', 'guidance'].includes(f.key),
    )
  }
  return fields
}
export const matches = (conditions: Inputs, values: Inputs) =>
  Object.entries(conditions).every(([key, expected]) =>
    typeof expected === 'boolean'
      ? Boolean(values[key]) === expected
      : Array.isArray(expected)
        ? expected.includes(values[key])
        : values[key] === expected,
  )
export const required = (f: UiField, values: Inputs) =>
  !!(f.required || (f.required_if && matches(f.required_if, values)))
export function resolved(draft: Draft, tpl?: Template) {
  const fields = fieldsFor(draft, tpl)
  const values: Inputs = tpl?.custom_form
    ? Object.fromEntries(fields.map((f) => [f.key, draft.values[f.key]]))
    : { ...draft.values }
  for (const f of fields) {
    if (f.type === 'select' && values[f.key] != null) values[f.key] = raw(values[f.key])
    if (values[f.key] == null && f.default !== undefined) values[f.key] = f.default
  }
  return { values, fields: fields.filter((f) => !f.visible_if || matches(f.visible_if, values)) }
}
export function imageIds(values: Inputs, includeMask = false) {
  const ids = [
    values[BASE],
    ...(Array.isArray(values[REFS]) ? values[REFS] : []),
    values[STYLE],
    values.reference_image_asset_id,
    ...Object.entries(values)
      .filter(([k]) => k.endsWith('_asset_id') && (includeMask || k !== MASK))
      .map(([, v]) => v),
  ]
  return [...new Set(ids.filter((x): x is string => typeof x === 'string' && !!x))]
}
export const fromRecipe = (recipe: Recipe): Draft => {
  const draft = blank(recipe.template || FREE),
    v = draft.values
  Object.assign(draft, {
    model: recipe.model ?? '',
    cover: recipe.cover,
    name: recipe.name,
    direction: recipe.direction ?? 'auto',
  })
  Object.assign(v, recipe.params ?? {}, { prompt: recipe.prompt ?? '' })
  const other: string[] = []
  for (const { asset, role, field } of recipe.refs ?? []) {
    // Custom graphs can have more than two distinct image inputs. Keep the
    // published slot name even if several references have the same label.
    if (
      draft.template !== FREE &&
      field &&
      /^[A-Za-z][A-Za-z0-9_]*$/.test(field) &&
      field !== 'reference_image' &&
      !/^reference_\d+$/.test(field)
    )
      v[field + '_asset_id'] = asset.id
    else if (asset.kind === 'mask' || /遮罩|mask_image/.test(role)) v[MASK] = asset.id
    else if (/白模|原图|base_image/.test(role)) v[BASE] = asset.id
    else if (draft.template === FREE) other.push(asset.id)
    else if (!v[STYLE]) v[STYLE] = asset.id
    else other.push(asset.id)
  }
  if (other.length) v[REFS] = other
  if (v[MASK]) v.mode = 'inpaint'
  if (draft.template === FREE) normalizeFree(v)
  return draft
}
function normalizeFree(v: Inputs) {
  if (typeof v.resolution === 'string') v.resolution = v.resolution.toUpperCase()
  if (v.aspect_ratio === '1:1 (Square)') v.aspect_ratio = '1:1'
  if (v[MASK]) v.mode = 'inpaint'
  const refs = imageIds(v)
  if (v.mode === 'inpaint') {
    if (!v[BASE]) v[BASE] = refs[0]
    v[REFS] = refs.filter((id) => id !== v[BASE])
  } else {
    v[REFS] = refs
    delete v[BASE]
  }
  delete v[STYLE]
  delete v.reference_image_asset_id
}
export function taskDraft(task: Task): Draft {
  const values = { ...task.inputs }
  for (const key of [
    'base_image',
    'style_image',
    'mask_image',
    'reference_image',
    'reference_image_asset_id',
    'input_image_asset_id',
  ]) {
    const target =
      key === 'input_image_asset_id' ? BASE : key.startsWith('reference_image') ? STYLE : key + '_asset_id'
    if (values[key] && !values[target]) values[target] = values[key]
    delete values[key]
  }
  if (values.aspect_ratio === '1:1 (Square)') values.aspect_ratio = '1:1'
  if (task.template_id === FREE) normalizeFree(values)
  else if (Array.isArray(values[REFS])) {
    const slots =
      task.template_id === WHITE
        ? [BASE, STYLE]
        : task.template_id === CONCEPT
          ? [STYLE]
          : task.template_id === REFINE
            ? [BASE]
            : []
    const remaining = values[REFS].filter((id) => !slots.some((key) => values[key] === id))
    for (const key of slots) if (!values[key] && remaining.length) values[key] = remaining.shift()
    delete values[REFS]
  }
  return {
    ...blank(task.template_id),
    values,
    model: task.model_id ?? '',
    source: task.source_node_id ?? undefined,
  }
}
export function withAnchor(draft: Draft, asset: Asset, nodeId: string, tpl?: Template): Draft {
  const v = { ...draft.values }
  const fields = fieldsFor(draft, tpl)
  const field = fields.find((f) => f.key === BASE) || fields.find((f) => f.type === 'image')
  if (field) {
    if (field.key === BASE && v[BASE] !== asset.id) delete v[MASK]
    v[field.key] = asset.id
  } else if (draft.template === FREE)
    v[REFS] = [
      asset.id,
      ...imageIds(v)
        .filter((x) => x !== asset.id)
        .slice(0, 4),
    ]
  return { ...draft, source: nodeId, values: v }
}
export const providerFor = (model: string, providers: CliProviderStatus[]) =>
  providers.find((p) => p.model_id === model)
export function refLimit(model?: ModelEndpoint, providers: CliProviderStatus[] = []) {
  return !model
    ? 5
    : !model.supports_reference_image
      ? 0
      : model.provider_type === 'local_cli'
        ? (providerFor(model.id, providers)?.max_reference_images ?? 4)
        : 5
}
export const maskCapable = (model: ModelEndpoint) =>
  model.enabled &&
  model.is_configured &&
  model.provider_type === 'openai_images' &&
  model.supports_reference_image &&
  !singleImageOnly(model)
export const singleImageOnly = (model: ModelEndpoint) =>
  model.provider_type === 'openai_images' &&
  /\.volces\.com(?:[/:]|$)/i.test(model.base_url) &&
  model.model_name.includes('seedream-3-0-t2i')
export function branch(template: string, values: Inputs) {
  if (template === WHITE && values.engine === 'opensource') return 'WF3B'
  if (template === CONCEPT && values[STYLE]) return 'WF1B'
  if (template === REFINE && values.mode === 'upscale') return 'WF4B'
  return primaryCode[template]
}
// Mirror the server's free-create preference for the cost hint only.
// Do not send a guessed model ID. The backend rechecks availability at submission.
export function automaticModel(
  models: ModelEndpoint[],
  providers: CliProviderStatus[],
  images: number,
  batch: number,
) {
  const eligible = models.filter(
    (m) => m.enabled && m.is_configured && (images === 0 || m.supports_reference_image),
  )
  return (
    eligible.find((m) => m.provider_type === 'local_cli' && images <= refLimit(m, providers)) ??
    eligible.find(
      (m) => m.provider_type !== 'local_cli' && (!singleImageOnly(m) || (images === 0 && batch === 1)),
    )
  )
}
// This is a precondition, not an explicit model selection. A server-side
// preference change must never silently charge a different provider.
export function expectedRoute(
  simulated: boolean,
  route: ModelEndpoint | undefined,
  template: Template | undefined,
  code: string,
): NonNullable<TaskRequest['expected_route']> {
  if (simulated) return { execution_mode: 'mock', target_id: null }
  if (template?.execution_mode === 'comfyui') return { execution_mode: 'comfyui', target_id: null }
  if (route)
    return {
      execution_mode: route.provider_type === 'local_cli' ? 'local_cli' : 'model_api',
      target_id: route.id,
    }
  if (
    template?.execution_mode === 'runninghub_workflow' ||
    template?.execution_mode === 'runninghub_webapp'
  ) {
    return {
      execution_mode: template.execution_mode,
      target_id: (code ? template.workflow_ids[code] : template.runninghub_id) || null,
    }
  }
  if (template?.model_id) return { execution_mode: template.execution_mode, target_id: template.model_id }
  return { execution_mode: 'mock', target_id: null }
}
export function prepare(
  draft: Draft,
  pid: string,
  tpl: Template | undefined,
  settings: SettingsInfo,
  models: ModelEndpoint[],
  providers: CliProviderStatus[],
): TaskRequest {
  if (draft.template !== FREE && !tpl) throw new Error('此工作流暂不可用，请切换工作流。')
  const { values, fields } = resolved(draft, tpl)
  if (tpl?.custom_form && draft.model) throw new Error('当前草稿使用旧的模型，请重置参数后重新确认。')
  const inputs: Inputs = {}
  const hub = customHub(draft, tpl) ? tpl : undefined
  const liveHub = hub && !settings.mock_mode && !!settings.api_key
  if (liveHub && !Object.keys(hub.field_mappings).length)
    throw new Error('请在工作流设置中绑定 RunningHub 节点和字段。')
  for (const f of fields) {
    const x = values[f.key]
    if (x == null || raw(x).trim() === '') {
      if (required(f, values))
        throw new Error('请先' + (isImage(f) ? '添加' : '填写') + '「' + f.label + '」。')
      continue
    }
    if (
      f.type === 'select' &&
      f.options &&
      !f.options.includes(raw(x)) &&
      !(draft.template === FREE && f.key === 'aspect_ratio')
    )
      throw new Error('请重新选择「' + f.label + '」。')
    if (
      (f.type === 'number' || f.type === 'slider') &&
      (typeof x !== 'number' ||
        !Number.isFinite(x) ||
        x < (f.min ?? -Infinity) ||
        x > (f.max ?? Infinity) ||
        (f.key === 'batch_size' && !Number.isInteger(x)))
    )
      throw new Error('请检查「' + f.label + '」的范围。')
    if (f.type === 'toggle' && typeof x !== 'boolean')
      throw new Error('请检查「' + f.label + '」的开关状态。')
    if (tpl?.custom_form && typeof x === 'number' && f.step) {
      const distance = (x - (f.min ?? 0)) / f.step
      if (Math.abs(distance - Math.round(distance)) > 0.000001)
        throw new Error('「' + f.label + '」的步长为 ' + f.step + '。')
    }
    if (hub && Object.keys(hub.field_mappings).length && !mapped(hub, f)) {
      if (required(f, values)) {
        if (liveHub) throw new Error('请在工作流设置中为「' + f.label + '」绑定节点和字段。')
      } else continue
    }
    inputs[f.key] = x
  }
  if (draft.template === FREE) {
    if (!/^[1-9]\d{0,3}:[1-9]\d{0,3}$/.test(raw(inputs.aspect_ratio)))
      throw new Error('画幅宽高需为 1 到 9999 的整数。')
    if (Array.isArray(values[REFS]) && values[REFS].length) inputs[REFS] = values[REFS]
    for (const key of ['style', 'background', 'strength', 'mode'])
      if (values[key] != null) inputs[key] = values[key]
  }
  if (tpl?.builtin_routing && draft.model && draft.template === GRAPHIC) inputs.background = '尝试抠图透明底'
  const model = models.find((m) => m.id === (draft.model || tpl?.model_id))
  const ids = imageIds(inputs)
  if (hub?.field_mappings[REFS] && ids.length) inputs[REFS] = ids
  if (draft.template === FREE && ids.length > 5)
    throw new Error('自由创作最多支持 5 张参考图，请移除多余图片。')
  if (!settings.mock_mode) {
    if (draft.model && (!model?.enabled || !model.is_configured))
      throw new Error('原模型不可用，请重新选择生成模型。')
    if (model && ids.length > refLimit(model, providers))
      throw new Error(
        '当前模型最多支持 ' + refLimit(model, providers) + ' 张参考图，请移除多余图片或更换模型。',
      )
    if (model && singleImageOnly(model) && (ids.length || Number(inputs.batch_size) > 1))
      throw new Error('当前 Seedream 渠道仅支持单张文生图。')
    const customMask =
      !draft.model &&
      tpl &&
      !tpl.builtin_routing &&
      (tpl.execution_mode.startsWith('runninghub') || tpl.execution_mode === 'comfyui') &&
      (tpl.field_mappings[MASK] || tpl.field_mappings.mask_image)
    if (inputs[MASK] && !(model && maskCapable(model)) && !customMask && tpl?.execution_mode !== 'mock')
      throw new Error('请为涂抹选择支持参考图的 OpenAI Images 编辑渠道，或配置带遮罩的工作流。')
    if (
      !draft.model &&
      tpl?.builtin_routing &&
      settings.api_key &&
      tpl.workflow_ids[branch(draft.template, values)]?.startsWith('YOUR_')
    )
      throw new Error('此分支尚未配置实际的 RunningHub 工作流 ID，请联系管理员。')
  }
  return {
    client_request_id: uid('req'),
    project_id: pid,
    template_id: draft.template,
    inputs,
    model_id: draft.model || null,
    parent_asset_id: ids[0] ?? null,
    source_node_id: draft.source ?? null,
  }
}
