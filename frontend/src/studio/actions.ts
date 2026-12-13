import { api, ApiError, STREAM, type TaskRequest } from '../api'
import type { CanvasNode, Asset, Project, StylePreset, Task, Template, VaultItem } from '../types'
import { cache, mergeAssets, mergeTask, refresh, refreshVault } from '../core/cache'
import {
  notify,
  report,
  snapshot,
  go,
  setSession,
  setDraft,
  open,
  loadDraft,
  currentTemplates,
} from '../core/session'
import { fileExtension, saveFile, errorMessage } from '../core/util'
import { blank, BASE, STYLE, fromRecipe, imageIds, refLimit, REFS, type Draft, withAnchor } from './form'
import { FREE, workflow } from './workflows'

import { taskEngine, taskCaption } from './taskStatus'
import { submitOnce } from './submission'

export async function submitTask(body: TaskRequest) {
  const task = await submitOnce(body).catch((error) => {
    if (
      error instanceof ApiError &&
      [
        'GENERATION_ROUTE_CHANGED',
        'TEMPLATE_NOT_FOUND',
        'INVALID_WORKFLOW',
        'MODEL_DISABLED',
        'MODEL_NOT_FOUND',
        'MODEL_NOT_CONFIGURED',
      ].includes(error.code)
    ) {
      refresh('settings', 'templates', 'models', 'providers', 'health')
    }
    throw error
  })
  await cache.cancelQueries({ queryKey: ['tasks', task.project_id] })
  mergeTask(task)
  refresh('tasks')
  return task
}
export async function uploadFiles(pid: string, files: File[]) {
  const assets: Asset[] = []
  for (const file of files) {
    try {
      assets.push(await api.upload(file, pid))
    } catch (e) {
      notify(file.name + ' · ' + errorMessage(e), true)
    }
  }
  mergeAssets(pid, assets)
  refresh('assets', 'projects')
  return assets
}
export async function download(url: string, name: string, vaultId?: string) {
  try {
    const file = await api.file(url)
    saveFile(file, name + '.' + fileExtension(file.type))
    if (vaultId) {
      try {
        await api.track(vaultId, 'download')
        refresh('gallery')
      } catch {
        notify('已下载，使用次数暂未更新。', true)
      }
    }
  } catch (e) {
    report(e)
  }
}
export async function adopt(asset: Asset) {
  const updated = await api.adopt(asset)
  mergeAssets(asset.project_id, [updated])
  cache.setQueryData<Task[]>(['tasks', asset.project_id], (old) =>
    old?.map((t) =>
      t.id === asset.source_task_id
        ? { ...t, output_assets: t.output_assets.map((a) => (a.id === asset.id ? updated : a)) }
        : t,
    ),
  )
  notify(updated.is_adopted ? '已标为采用' : '已取消采用')
  refresh('assets', 'tasks')
}
export async function applyAsset(asset_id: string, preset_name?: string) {
  const item = await api.apply({ asset_id, submission_type: preset_name ? 'template' : 'asset', preset_name })
  refreshVault()
  notify(
    item.status === 'approved' ? '这张图已入库' : preset_name ? '模板申请已交给总监审批' : '已提交入库申请',
  )
  return item
}
export function pickWorkflow(pid: string, tpl: Template, sample?: string, name?: string, cover?: string) {
  const original = loadDraft(pid, tpl.id)
  const draft: Draft = {
    ...original,
    name,
    cover,
    model: '',
    values: { ...original.values },
    direction: tpl.category === 'refine' ? 'auto' : tpl.category,
  }
  if (sample) {
    draft.values.prompt = sample
    draft.undo = undefined
    draft.model = ''
    if (tpl.id === 'image_refine_inpaint') draft.values.mode = tpl.builtin_routing ? 'edit' : 'global'
    if (tpl.id === 'graphic_asset_icon') draft.values.style = '扁平 Icon'
  }
  setDraft(pid, draft, true)
}
function showRecipe(draft: Draft, assets: Asset[], pid = STREAM, referenceOnly = false) {
  mergeAssets(pid, assets)
  refresh('gallery', 'assets', 'presets')
  if (pid === STREAM) go('create')
  setDraft(pid, draft, true)
  notify(
    referenceOnly
      ? '已添加参考图，可继续填写画面描述。'
      : '已载入' + (draft.name || workflow(draft.template)?.name || '创作配方') + '，可继续调整。',
  )
}
export async function validateReferenceSlot(draft: Draft) {
  let limit = 5
  if (draft.model) {
    const [settings, models, providers] = await Promise.all([
      cache.ensureQueryData({ queryKey: ['settings'], queryFn: api.settings }),
      cache.ensureQueryData({ queryKey: ['models'], queryFn: api.models }),
      cache.ensureQueryData({ queryKey: ['providers'], queryFn: api.providers }),
    ])
    if (!settings.mock_mode) {
      const model = models.find((m) => m.id === draft.model)
      if (!model?.enabled || !model.is_configured) throw new Error('自由创作的模型暂不可用，请先更换模型。')
      limit = refLimit(model, providers)
    }
  }
  const occupied =
    imageIds(draft.values).length + (draft.values.mode === 'inpaint' && !draft.values[BASE] ? 1 : 0)
  if (!limit) throw new Error('自由创作当前仅支持文字，请先切换到可使用参考图的模型。')
  if (occupied >= limit) throw new Error('自由创作的 ' + limit + ' 个参考图槽已满，请先移除一张图片。')
}
export async function remix(item: VaultItem, asReference = false, newDraft = false) {
  const active = snapshot().drafts[STREAM]
  const draftForReference = newDraft ? blank() : active?.template === FREE ? active : loadDraft(STREAM, FREE)
  if (asReference) await validateReferenceSlot(draftForReference)
  const actor = snapshot().name
  const { asset, reference_assets } = await api.import(
    item.id,
    STREAM,
    asReference ? 'use_as_reference' : 'remix',
  )
  const copies = [asset, ...reference_assets.map((r) => r.asset)]
  if (actor !== snapshot().name || active !== snapshot().drafts[STREAM]) {
    mergeAssets(STREAM, copies)
    refresh('gallery', 'assets')
    notify('草稿或身份已切换，图片已保留在素材中。')
    return
  }
  if (asReference) {
    const draft = draftForReference
    const previous = draft.values[REFS]
    const refs = Array.isArray(previous) ? previous : []
    const next = [...refs, asset.id]
    showRecipe({ ...draft, values: { ...draft.values, [REFS]: next } }, copies, STREAM, true)
    return
  }
  const draft = fromRecipe({
    template: item.template_id,
    model: item.model_id,
    prompt: item.prompt,
    params: item.params,
    refs: reference_assets,
    name: item.preset_name || undefined,
    direction: item.direction,
    cover: item.url,
  })
  showRecipe(draft, copies)
}
export async function useTeamStyle(
  preset: StylePreset,
  pid = STREAM,
  anchor?: { asset: Asset; nodeId: string },
) {
  const { preset: p, reference_assets } = await api.usePreset(preset.id, pid)
  const draft = fromRecipe({
    template: p.base_template_id,
    prompt: p.prompt,
    params: p.params,
    refs: reference_assets,
    direction: p.direction,
    name: p.name,
    cover: p.cover_url,
  })
  const tpl = currentTemplates().find((t) => t.id === p.base_template_id)
  const original = tpl?.ui_schema.fields.some((f) => f.key === BASE)
  const canAttach = original || (!draft.values[STYLE] && tpl?.ui_schema.fields.some((f) => f.key === STYLE))
  const next = anchor && canAttach ? withAnchor(draft, anchor.asset, anchor.nodeId, tpl) : draft
  showRecipe(
    next,
    reference_assets.map((r) => r.asset),
    pid,
  )
  return next
}
export const sendToCanvas = (asset: Asset, sourceNode?: CanvasNode) =>
  open({ kind: 'send', asset, sourceNode })
export function showProject(project: Project) {
  go('canvas', { project: project.id })
}
export function startStudioTask(task: Task) {
  if (snapshot().page === 'create' || snapshot().page === 'history') {
    go('history')
    setSession({ focusTask: task.id })
  }
  notify(taskEngine(task) + ' · 已提交「' + taskCaption(task) + '」')
}
