import { useEffect, useState, useRef, useLayoutEffect } from 'react'
import {
  ArrowRight,
  ArrowUp,
  ChevronUp,
  Maximize2,
  ChevronDown,
  ChevronLeft,
  CornerDownLeft,
  RotateCcw,
  Undo2,
  WandSparkles,
  X,
  Sparkles,
  LoaderCircle,
  SlidersHorizontal,
  PenLine,
  Plus,
} from 'lucide-react'
import { api, STREAM, type Inputs } from '../api'
import type { Asset, Task } from '../types'
import { useAssets, useDelay, useModels, useProviders, useSettings, useTemplates } from '../core/cache'
import {
  open,
  restoreDraft,
  editDraft,
  go,
  loadDraft,
  notify,
  setDraft,
  setSession,
  snapshot,
  useSession,
} from '../core/session'
import { imageFiles, printable } from '../core/util'
import { IconButton, Labeled, Picture, Popup, Failure, useJob } from '../ui/common'
import { FREE, REFINE, workflow, workflowName, branchNames } from './workflows'
import {
  BASE,
  MASK,
  REFS,
  customHub,
  blank,
  imageIds,
  isImage,
  raw,
  resolved,
  prepare,
  required,
  branch,
  maskCapable,
  refLimit,
  withAnchor,
  automaticModel,
  expectedRoute,
  type Draft,
} from './form'
import { frameConflict } from './aspect'
import { PromptReview } from './PromptReview'
import { Field, InlineField, ModelSelect } from './Controls'
import { References } from './References'
import { startStudioTask, submitTask, uploadFiles } from './actions'

const cursorPositions = new Map<string, { value: string; start: number; end: number }>()
const initial = blank()
type Props = {
  pid?: string
  anchor?: { asset: Asset; nodeId: string; title?: string }
  detach?: () => void
  hide?: () => void
  onSubmit?: (task: Task, draft: Draft) => void
}
export default function Composer({ pid = STREAM, anchor, detach, hide, onSubmit = startStudioTask }: Props) {
  const studio = pid === STREAM
  const draft = useSession((s) => s.drafts[pid] ?? initial)
  const editor = useSession((s) => s.mobileEditor)
  const templates = useTemplates(),
    models = useModels(),
    providers = useProviders(),
    assets = useAssets(pid),
    settings = useSettings()
  const tpl = templates.data?.find((t) => t.id === draft.template)
  const free = draft.template === FREE
  const info = tpl?.custom_form ? undefined : workflow(draft.template)
  const missingWorkflow = !free && templates.isSuccess && !tpl
  const configured = !!tpl?.custom_form
  const [parametersOpen, setParametersOpen] = useState(false)
  useEffect(() => setParametersOpen(false), [draft.template, pid])
  const { fields, values } = resolved(draft, tpl)
  const promptField = fields.find((f) => f.key === 'prompt')
  const images = fields.filter(isImage)

  const prompt = raw(values.prompt)
  const model = models.data?.find((m) => m.id === (draft.model || tpl?.model_id))
  const mock = !!settings.data?.mock_mode
  const brush = values.mode === 'inpaint'
  const canBrush =
    mock ||
    tpl?.execution_mode === 'mock' ||
    (!!model && maskCapable(model)) ||
    (!draft.model &&
      !!tpl &&
      !tpl.builtin_routing &&
      !!(tpl.field_mappings[MASK] || tpl.field_mappings.mask_image))
  const controls = fields
    .filter((f) => !isImage(f) && f.key !== 'prompt')
    .map((f) =>
      f.key === 'mode'
        ? {
            ...f,
            option_labels: { ...f.option_labels, edit: '文字改图', upscale: '高清放大' },
            options: f.options?.filter((o) => o !== 'inpaint' || canBrush),
          }
        : f.key === 'new_resolution'
          ? { ...f, option_labels: { '2048': '2K', '3840': '4K' } }
          : f,
    )
  const ratio = raw(values.aspect_ratio)
  const conflict = frameConflict(
    prompt,
    ratio,
    controls.find((field) => field.key === 'aspect_ratio')?.options,
    free,
  )
  const limit = mock ? 5 : refLimit(model, providers.data)
  const references = imageIds(values)
  const extraLimit = Math.max(0, limit - (free && brush ? 1 : 0))
  const [suggest, setSuggest] = useState<string | null>(null)
  const delayed = useDelay(prompt, 420)
  const [drag, setDrag] = useState(false)
  const [error, setError] = useState('')
  const optimizeJob = useJob(),
    uploadJob = useJob(),
    generateJob = useJob()
  const scroller = useRef<HTMLDivElement>(null)
  const text = useRef<HTMLTextAreaElement>(null)
  const hasImages = references.length > 0
  const role = useSession((s) => s.role)
  const panel = useRef<HTMLElement>(null)
  const [review, setReview] = useState<{
    draft: Draft
    suggestion: string
    source?: string
    existing?: boolean
  }>()
  const history = useSession((s) => studio && s.page === 'history')
  const request = useSession((s) => s.focusRequest)
  const focusTask = useSession((s) => s.focusTask)
  useEffect(() => {
    if (history && focusTask) fold(true)
  }, [focusTask, history])
  const previous = useSession((s) => s.previous[pid])
  const saveFailed = useSession((s) => s.draftStorageError)
  const [folded, fold] = useState(history)
  const wantsPhoto = images.find((f) => required(f, values) && !values[f.key])
  const cursorId = JSON.stringify([role, pid, draft.source, draft.template, draft.name])
  useLayoutEffect(() => {
    if (!studio) return
    const root = panel.current
    const el = text.current
    if (!root || !el) return
    const resize = () => {
      el.style.height = '0px'
      el.style.height = Math.max(history ? 44 : 78, Math.min(156, el.scrollHeight)) + 'px'
    }
    resize()
    const ob = new ResizeObserver(resize)
    ob.observe(root)
    return () => ob.disconnect()
  }, [studio, prompt, history, folded, !!promptField, request])
  useLayoutEffect(() => {
    if (!studio || !editor) return
    if (history) fold(false)
    else panel.current?.closest('.create-scroll')?.scrollTo({ top: 0 })
    setSession({ mobileEditor: false })
    const node = panel.current
    requestAnimationFrame(() =>
      node
        ?.querySelector<HTMLElement>('.missing-picture .drop-area,textarea')
        ?.focus({ preventScroll: true }),
    )
  }, [request, editor, studio, history])
  useLayoutEffect(() => {
    const el = text.current
    if (!el) return
    const pos = cursorPositions.get(cursorId)
    if (pos?.value === el.value) el.setSelectionRange(pos.start, pos.end)
  }, [cursorId, folded])
  useEffect(() => {
    setReview(undefined)
    setError('')
  }, [cursorId, draft.model, draft.values.mode])
  const needsRecommendation = free && !draft.presetId && !draft.name && !brush
  useEffect(() => {
    const ctrl = new AbortController()
    setSuggest(null)
    if (needsRecommendation && delayed.trim() && prompt === delayed)
      api
        .recommend(delayed, hasImages, ctrl.signal)
        .then((result) => {
          if (!ctrl.signal.aborted) setSuggest(result.template_id)
        })
        .catch(() => {})
    return () => ctrl.abort()
  }, [delayed, needsRecommendation, hasImages, prompt])
  useEffect(() => {
    setError('')
    scroller.current?.scrollTo(0, 0)
  }, [pid, draft.template, draft.name, draft.source])
  useEffect(() => {
    if (editor && studio) scroller.current?.scrollTo({ top: 0, behavior: 'smooth' })
  }, [editor, studio, draft.name])
  const change = (patch: Inputs) => {
    const actual = snapshot().drafts[pid] ?? initial
    const imageChange = Object.keys(patch).some((k) => k === REFS || k.endsWith('_asset_id'))
    if (
      actual.template !== draft.template ||
      (imageChange &&
        (actual.model !== draft.model ||
          actual.source !== draft.source ||
          actual.name !== draft.name ||
          actual.values.mode !== draft.values.mode ||
          JSON.stringify(imageIds(actual.values, true)) !== JSON.stringify(imageIds(draft.values, true))))
    ) {
      if (imageChange) notify('创作参数已变更，上传的图片可从当前素材中选择。')
      return
    }
    setError('')
    if ('mode' in patch && patch.mode !== values.mode && draft.template === REFINE) {
      const mode = raw(patch.mode)
      const saved = loadDraft(pid, REFINE, draft.source, mode)
      const same = !!saved.values[BASE] && saved.values[BASE] === values[BASE]
      const sameTool = same && draft.model === saved.model
      const next = { ...actual, values: { ...(sameTool ? saved.values : {}), mode, [BASE]: values[BASE] } }
      if (mode === 'inpaint' && !mock && tpl?.builtin_routing && !model)
        next.model = models.data?.find(maskCapable)?.id ?? ''
      setDraft(pid, next)
      return
    }
    if ('mode' in patch && patch.mode !== 'inpaint') patch[MASK] = null
    const next = {
      ...actual,
      ...('prompt' in patch ? { undo: undefined } : {}),
      values: { ...actual.values, ...patch },
    }
    if (imageChange && anchor && imageIds(next.values)[0] !== anchor.asset.id) {
      next.source = undefined
      detach?.()
      notify('已切换为独立创作，原图草稿仍保留。')
    }
    if (patch.mode === 'inpaint' && !mock && tpl?.builtin_routing && !model) {
      next.model = models.data?.find(maskCapable)?.id ?? ''
    }
    setDraft(pid, next)
  }
  function select(key: string, recommend = false) {
    const template = templates.data?.find((t) => t.id === key)
    let next = loadDraft(pid, key, anchor?.nodeId)
    if (template?.custom_form) {
      next = { ...next, model: '' }
      if (anchor && !template.ui_schema.fields.some((f) => f.type === 'image')) {
        detach?.()
        setDraft(pid, { ...next, source: undefined }, true)
        notify('此工作流不接收底图，将在画布上独立生成。')
        return
      }
    }
    if (recommend && free && template) {
      const slots = template.ui_schema.fields.filter((f) => f.type === 'image')
      const refs = Object.fromEntries(slots.map((f, i) => [f.key, references[i] ?? null]))
      next = { ...blank(key), values: { prompt, ...refs } }
      const applied = resolved(next, template)
      const nextRatio = applied.fields.some((f) => f.key === 'aspect_ratio')
        ? raw(applied.values.aspect_ratio)
        : '跟随输入图'
      const figure = template.builtin_routing ? branch(template.id, applied.values) : ''
      const channel =
        mock || template.execution_mode === 'mock'
          ? '模拟工作流'
          : template.execution_mode.startsWith('runninghub')
            ? 'RunningHub ' + figure
            : '跟随工作流'
      const take = slots.map((f) => (refs[f.key] ? '已带入' : '待添加') + f.label).join('，')
      if (anchor) next = withAnchor(next, anchor.asset, anchor.nodeId, template)
      open({
        kind: 'confirm',
        title: '切换到' + workflowName(key) + '？',
        message: [
          '将使用 ' +
            channel +
            '，' +
            (nextRatio === ratio ? '保留画幅 ' + ratio : '画幅从 ' + ratio + ' 改为 ' + nextRatio) +
            '。',
          take ? take + '。' : '工作流只接受文字。',
          references.length > slots.length ? '多出的图片仅保留在原稿中。' : '',
          '自由创作的模型、文字及图片仍会保留。切换不会发起生成。',
        ].join(''),
        action: '带入工作流',
        confirm: () => setDraft(pid, next, true),
      })
      return
    }
    if (anchor) next = withAnchor(next, anchor.asset, anchor.nodeId, template)
    setDraft(pid, next, true)
  }
  async function addFiles(files: File[]) {
    if (!files.length) return
    const available = images.filter((i) => i.type === 'image' && !values[i.key])
    const refs = Array.isArray(values[REFS]) ? values[REFS] : []
    const room = free ? Math.max(0, extraLimit - refs.length) + available.length : available.length
    if (room < 1) {
      notify('没有可用的图片槽，请更换模型或移除已有图片。', true)
      return
    }
    if (files.length > room) notify('将使用前 ' + room + ' 张图片。')
    await uploadJob.run(async () => {
      const result = await uploadFiles(pid, files.slice(0, room))
      if (!result.length) return
      const patch: Inputs = Object.fromEntries(
        result.slice(0, available.length).map((a, i) => [available[i].key, a.id]),
      )
      if (patch[BASE]) patch[MASK] = null
      if (free) patch[REFS] = [...refs, ...result.slice(available.length).map((a) => a.id)]
      change(patch)
    })
  }
  const suggested = templates.data?.find((t) => t.id === suggest && !t.custom_form)
  async function optimize() {
    if (!prompt.trim()) return
    await optimizeJob.run(async () => {
      const result = await api.optimize({
        prompt,
        direction: draft.direction,
        reference_asset_ids: references,
        target_engine: 'auto',
      })
      const active = snapshot().drafts[pid]
      if (active !== draft) {
        notify('内容已变更，保留你刚才的编辑。')
        return
      }
      setReview({
        draft,
        suggestion: result.optimized_prompt,
        source: result.used_model === 'local_rule_fallback' ? '本地规则优化' : result.used_model,
      })
    })
  }
  const manual = !!draft.model
  const code = tpl?.builtin_routing && !manual && !brush ? branch(tpl.id, values) : ''
  const automatic = free && !manual
  const route = automatic
    ? automaticModel(models.data ?? [], providers.data ?? [], references.length, Number(values.batch_size))
    : model
  const local = route?.provider_type === 'local_cli'
  const isSimulated =
    mock ||
    (!manual &&
      !!tpl &&
      (tpl.execution_mode === 'mock' ||
        (tpl.execution_mode.startsWith('runninghub') && (!settings.data?.api_key || !tpl.runninghub_id)))) ||
    (automatic && models.isSuccess && !route)
  const ready =
    !!settings.data && (free || !!tpl) && (mock || (!free && !manual && !tpl?.model_id) || models.isSuccess)
  const count = controls.some((f) => f.key === 'batch_size') ? Number(values.batch_size || 1) : 1
  const cost =
    tpl?.execution_mode === 'comfyui'
      ? '发送到指定服务'
      : local
        ? '使用订阅额度'
        : route
          ? '可能计费'
          : '消耗积分'
  const channel = route
    ? local
      ? printable(route.id)
      : route.name
    : code
      ? 'RunningHub ' + code
      : tpl?.execution_mode.startsWith('runninghub')
        ? 'RunningHub'
        : tpl?.execution_mode === 'comfyui'
          ? 'ComfyUI 直连'
          : '工作流'
  const unavailable = ready && !mock && manual && (!route || !route.enabled || !route.is_configured)
  const hint = missingWorkflow
    ? '此工作流已移除'
    : !ready
      ? '正在读取渠道'
      : unavailable
        ? '原模型不可用，请换一个模型'
        : isSimulated
          ? mock || tpl?.execution_mode === 'mock'
            ? '模拟生成 · 不消耗额度'
            : '预计模拟生成 · 暂无可用渠道'
          : configured && !controls.some((f) => f.key === 'batch_size')
            ? channel + ' · ' + cost
            : (automatic ? '预计 ' : '') + channel + ' · ' + count + ' 张 · ' + cost
  const disabled =
    generateJob.busy ||
    optimizeJob.busy ||
    uploadJob.busy ||
    !ready ||
    unavailable ||
    missingWorkflow ||
    (brush && !canBrush)
  function submit() {
    if (disabled) return
    if (conflict && !wantsPhoto) {
      open({
        kind: 'confirm',
        title: '按当前画幅 ' + ratio + ' 生成？',
        message:
          '描述中写的是 ' +
          conflict.value +
          '。继续会保留原文，按 ' +
          ratio +
          ' 提交。也可以取消后调整画幅或文字。' +
          hint,
        action: '按 ' + ratio + ' 生成',
        confirm: () => {
          if ((snapshot().drafts[pid] ?? initial) !== draft) {
            notify('草稿已更新，请核对后再提交。', true)
            return
          }
          send()
        },
      })
      return
    }
    send()
  }
  function send() {
    if (!studio && (draft.source !== anchor?.nodeId || (anchor && references[0] !== anchor.asset.id))) {
      setError('底图与选中图层不一致，请重新选择编辑对象。')
      return
    }
    setError('')
    void generateJob.run(
      async () => {
        const payload = prepare(draft, pid, tpl, settings.data!, models.data ?? [], providers.data ?? [])
        const task = await submitTask({
          ...payload,
          expected_route: { ...expectedRoute(isSimulated, route, tpl, code), revision: tpl?.revision },
        })
        onSubmit(task, draft)
      },
      (e) => {
        if (configured) setParametersOpen(true)
        const message = e instanceof Error ? e.message : '提交失败'
        setError(message)
        if (wantsPhoto)
          panel.current?.querySelector<HTMLButtonElement>('.missing-picture .drop-area')?.focus()
        else if (!prompt.trim() && promptField) text.current?.focus()
      },
    )
  }
  const options = (key: string) => (
    <button
      className="menu-item"
      key={key}
      type="button"
      aria-pressed={draft.template === key}
      onClick={() => select(key)}
    >
      {key === FREE ? (
        <PenLine size={19} />
      ) : (
        <Picture
          url={
            templates.data?.find((t) => t.id === key)?.cover_url ||
            workflow(key)?.cover ||
            '/templates/tool_white_model.jpg'
          }
        />
      )}
      <span>{workflowName(key, templates.data)}</span>
    </button>
  )
  const label = draft.label || workflowName(draft.template, templates.data)
  const details = (
    <Popup
      label="切换创作方式"
      className="mode-picker"
      panelClass="workflow-options"
      trigger={
        <>
          <span className="ellipsis">{label}</span>
          <ChevronDown size={16} />
        </>
      }
    >
      {(hide) => (
        <div onClick={hide}>
          {options(FREE)}
          <div className="menu-label">工作流</div>
          {(templates.data ?? []).map((t) => options(t.id))}
        </div>
      )}
    </Popup>
  )
  function reset() {
    const next = blank(draft.template)
    setDraft(pid, anchor ? withAnchor(next, anchor.asset, anchor.nodeId, tpl) : next, false, true)
    setError('')
  }
  const isIdle = free && !prompt && !hasImages && !draft.name && !draft.model
  const modeTitle = draft.name || label
  const resetButton = (
    <IconButton label="重置当前参数" onClick={reset}>
      <RotateCcw size={16} />
    </IconButton>
  )
  const restore =
    previous && previous.source === draft.source ? (
      <button
        className="text-action restore-draft"
        title={previous.name || raw(previous.values.prompt) || '上一份草稿'}
        type="button"
        onClick={() => restoreDraft(pid)}
      >
        <Undo2 size={14} />
        上一稿
      </button>
    ) : null
  const direction = (
    <Popup
      label="提示词优化方向"
      align="right"
      className="direction"
      trigger={
        <>
          {draft.direction === 'auto' ? '自动识别' : draft.direction === 'spatial' ? '空间设计' : '平面设计'}
          <ChevronDown size={13} />
        </>
      }
    >
      {(hide) =>
        (['auto', 'spatial', 'graphic'] as const).map((key, i) => (
          <button
            type="button"
            className="menu-item"
            key={key}
            aria-pressed={draft.direction === key}
            onClick={() => {
              editDraft(pid, { direction: key })
              hide()
            }}
          >
            {['自动识别', '空间设计', '平面设计'][i]}
          </button>
        ))
      }
    </Popup>
  )
  const expand = promptField && (
    <IconButton label="展开编辑" onClick={() => setReview({ draft, suggestion: prompt, existing: true })}>
      <Maximize2 size={16} />
    </IconButton>
  )
  const optimizeButton = promptField && (
    <button
      type="button"
      className="optimize"
      disabled={optimizeJob.busy}
      aria-busy={optimizeJob.busy}
      aria-label={optimizeJob.busy ? '正在优化提示词' : '优化提示词'}
      onClick={() => (prompt.trim() ? void optimize() : text.current?.focus())}
    >
      {optimizeJob.busy ? <LoaderCircle size={15} className="spin" /> : <WandSparkles size={15} />}
      <span>{optimizeJob.busy ? '优化中' : studio ? '优化' : '优化提示词'}</span>
    </button>
  )
  const undo = draft.undo !== undefined && (
    <button type="button" className="text-action" onClick={() => change({ prompt: draft.undo })}>
      <Undo2 size={14} />
      还原
    </button>
  )
  const promptBox = promptField && (
    <textarea
      ref={text}
      aria-label="画面描述"
      value={prompt}
      rows={3}
      onChange={(e) => change({ prompt: e.target.value })}
      onSelect={(e) => {
        const el = e.currentTarget
        cursorPositions.set(cursorId, { value: el.value, start: el.selectionStart, end: el.selectionEnd })
      }}
      placeholder={
        configured
          ? promptField.label + '…'
          : info?.placeholder || '描述想创作的展厅空间、商业美陈、海报主视觉或平面素材…'
      }
      onKeyDown={(e) => {
        if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && e.keyCode !== 229) {
          e.preventDefault()
          if (!e.repeat) submit()
        }
      }}
    />
  )
  const recommendation = suggested && needsRecommendation && (
    <button type="button" className="recommend" onClick={() => select(suggested.id, true)}>
      <Sparkles size={14} />
      推荐使用{workflowName(suggested.id)}
      <ArrowRight size={14} />
    </button>
  )
  const covered =
    anchor && !free
      ? images.find((f) => f.type === 'image' && values[f.key] === anchor.asset.id)?.key
      : undefined
  const visibleImages = images.filter((f) => f.key !== covered && (canBrush || f.type !== 'mask'))
  const referenceFields = (free || visibleImages.length > 0) && (
    <References
      key={pid + draft.template + draft.source}
      job={uploadJob}
      pid={pid}
      images={visibleImages}
      free={free}
      compact={studio}
      custom={configured}
      limit={extraLimit}
      change={change}
      values={values}
      assets={assets.data ?? []}
    />
  )
  const modelPicker = configured ? null : (
    <ModelSelect
      models={models.data || []}
      value={draft.model}
      short={studio}
      onChange={(key) => {
        const apply = () => {
          setError('')
          editDraft(pid, {
            model: key,
            values: {
              ...draft.values,
              ...(tpl?.builtin_routing && key && values.mode === 'upscale' ? { mode: 'global' } : {}),
              ...(tpl?.builtin_routing && !key && values.mode === 'global' ? { mode: 'edit' } : {}),
            },
          })
        }
        if (key && !manual && tpl?.builtin_routing && !brush)
          open({
            kind: 'confirm',
            title: '改用单独模型？',
            message:
              '将绕过当前工作流。专属引擎、风格强度、重绘幅度和放大档位不会传给单独模型。已填的图片和文字会保留。',
            action: '切换模型',
            confirm: apply,
          })
        else apply()
      }}
      mask={brush}
      mock={mock}
      bound={
        tpl &&
        (tpl.execution_mode === 'mock'
          ? '模拟生成'
          : model && !manual
            ? model.name
            : code
              ? branchNames[code]
              : tpl.name)
      }
    />
  )
  const Control = studio && !configured ? InlineField : Field
  const mainControl = (f: { key: string }) =>
    !configured && !studio && draft.template === REFINE && ['mode', 'new_resolution'].includes(f.key)
  const fieldControl = (f: (typeof controls)[number]) => (
    <Control field={f} key={f.key} free={free} value={values[f.key]} change={(v) => change({ [f.key]: v })} />
  )
  const toolControls = controls.filter((f) => !mainControl(f)).map(fieldControl)
  const editControls = controls.filter(mainControl).map(fieldControl)
  const notice = (
    <>
      {templates.error && <Failure error={templates.error} retry={templates.refetch} />}
      {settings.error && <Failure error={settings.error} retry={settings.refetch} />}
      {models.error && <Failure error={models.error} retry={models.refetch} />}
      {assets.error && <Failure error={assets.error} retry={assets.refetch} />}
      {saveFailed && <div className="form-error">本机存储空间不足，草稿仅在当前页面保留。</div>}
      {missingWorkflow && <div className="form-error">此工作流已移除。原稿仍保留，请切换创作方式。</div>}
      {!configured && customHub(draft, tpl) && <div className="note">自定义工作流只接收已绑定的参数。</div>}
      {draft.template === REFINE && values.mode === 'edit' && (
        <div className="note">文字改图可能改变其他区域，请写明保留项。</div>
      )}
      {values.mode === 'upscale' && (
        <div className="note">
          目标边长 {raw(values.new_resolution)} px，实际尺寸以成图为准。点击「开始放大」生成新图，原图保留。
        </div>
      )}
      {brush && !canBrush && (
        <button
          type="button"
          className="text-action"
          onClick={() =>
            draft.template === REFINE
              ? change({ mode: 'edit' })
              : change({ mode: null, [MASK]: null, [BASE]: null, [REFS]: references })
          }
        >
          改用文字指令
        </button>
      )}
      {brush && (
        <div className="note">
          {mock
            ? '模拟模式仅保存遮罩。'
            : canBrush
              ? '涂抹选区将随原图一同提交。'
              : '当前渠道不支持选区重绘，请切换为文字改图或选用支持遮罩的模型。'}
        </div>
      )}
      {conflict && (
        <div className="frame-conflict" role="group" aria-label="核对画幅">
          <span>
            描述为 {conflict.value}，{conflict.supported ? '当前画幅' : '此工具不支持该比例，当前画幅'}为{' '}
            {ratio}
          </span>
          {conflict.supported && (
            <button type="button" onClick={() => change({ aspect_ratio: conflict.value })}>
              画幅改为 {conflict.value}
            </button>
          )}
          <button
            type="button"
            onClick={() =>
              setDraft(pid, { ...draft, undo: prompt, values: { ...draft.values, prompt: conflict.revised } })
            }
          >
            文字改为 {ratio}
          </button>
        </div>
      )}
    </>
  )
  const warning = error && (
    <div role="alert" className="form-error">
      {error}
      <IconButton label="关闭提示" onClick={() => setError('')}>
        <X size={14} />
      </IconButton>
    </div>
  )
  const routeNote = (
    <div className="route-note">
      <span className={'dot' + (isSimulated ? ' muted' : '')} />
      <span title={hint}>{hint}</span>
      <button
        type="button"
        aria-label="渠道设置"
        title="渠道设置"
        onClick={() =>
          go('settings', {
            settings:
              local || role === 'member'
                ? 'cli'
                : role === 'director'
                  ? 'workflow'
                  : route && !mock
                    ? 'model'
                    : 'hub',
          })
        }
      >
        <SlidersHorizontal size={14} />
      </button>
    </div>
  )
  const jobBusy = generateJob.busy || uploadJob.busy
  const action = uploadJob.busy
    ? '正在添加图片'
    : generateJob.busy
      ? '正在提交'
      : values.mode === 'upscale'
        ? '开始放大'
        : studio
          ? '生成图像'
          : '生成到画布'
  const generate = (
    <button
      type="button"
      className="generate"
      disabled={disabled}
      onClick={submit}
      aria-label={action}
      title={action + ' · ' + hint + '（回车生成，Shift + 回车换行）'}
    >
      {jobBusy ? (
        <LoaderCircle size={18} className="spin" />
      ) : studio ? (
        <ArrowUp size={21} />
      ) : (
        <Sparkles size={18} />
      )}
      {!studio && (
        <>
          {action}
          <kbd>
            <CornerDownLeft size={14} />
          </kbd>
        </>
      )}
    </button>
  )
  const hasSample = studio && !free && info && promptField && !prompt
  const sample = hasSample && (
    <button type="button" className="text-action" onClick={() => change({ prompt: info.sample })}>
      <Plus size={14} />
      示例描述
    </button>
  )
  const working = !!prompt.trim() || hasImages || !free || manual || isSimulated
  const full = history && folded
  return (
    <section
      ref={panel}
      aria-label="创作参数"
      className={
        (studio ? 'studio-composer' : 'composer board-composer') +
        (configured ? ' custom-composer' : '') +
        (isIdle ? ' idle' : '') +
        (full ? ' folded' : '')
      }
      onDragOver={(e) => {
        e.preventDefault()
        setDrag(true)
        if (history) fold(false)
      }}
      onDragLeave={(e) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setDrag(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        void addFiles(imageFiles(e.dataTransfer.files))
      }}
      onPaste={(e) => {
        const files = imageFiles(e.clipboardData.files)
        if (files.length) {
          e.preventDefault()
          e.stopPropagation()
          void addFiles(files)
        }
      }}
    >
      {studio ? (
        full ? (
          <button type="button" className="reopen-composer" onClick={() => fold(false)}>
            <PenLine size={17} />
            <strong>继续创作</strong>
            <span className="ellipsis">{prompt || modeTitle}</span>
            <ChevronUp size={18} />
          </button>
        ) : (
          <>
            {!history && (
              <h1 className="studio-title">{free && !draft.name ? '今天想创作什么' : modeTitle}</h1>
            )}
            <div className="write-card">
              {(!free || draft.name || history) && (
                <div className="write-cap">
                  {(!free || draft.name) && (
                    <IconButton label="返回自由创作" onClick={() => select(FREE)}>
                      <ChevronLeft size={16} />
                    </IconButton>
                  )}
                  {history || draft.name ? (
                    details
                  ) : (
                    <button type="button" className="text-action" onClick={() => select(FREE)}>
                      自由创作
                    </button>
                  )}
                  {draft.name && draft.cover && <Picture url={draft.cover} alt="配方封面" />}
                  {draft.name && <span className="ellipsis">{history ? draft.name : '模板配方'}</span>}
                  <span className="fill" />
                  {sample}
                  {history && (
                    <IconButton label="收起创作面板" onClick={() => fold(true)}>
                      <ChevronDown size={19} />
                    </IconButton>
                  )}
                </div>
              )}
              <div className="writing">
                {referenceFields}
                {promptField ? (
                  <div className="write-text">
                    {promptBox}
                    <div className="expand-button">{expand}</div>
                  </div>
                ) : (
                  <div className="scale-description">
                    {missingWorkflow ? (
                      '可返回自由创作或选择新的工作流。'
                    ) : configured ? (
                      tpl?.description || '填写图片和参数后生成。'
                    ) : (
                      <>
                        按原图比例放大，目标长边 {raw(values.new_resolution)} 像素。选择尺寸后点击右下角箭头。
                      </>
                    )}
                  </div>
                )}
                {configured && toolControls.length > 0 && (parametersOpen || controls.length <= 4) && (
                  <div className="flow-controls">{toolControls}</div>
                )}
                <div className="quick-tools">
                  {optimizeButton}
                  {undo}
                  {modelPicker && <div className="quick-model">{modelPicker}</div>}
                  {configured && toolControls.length > 4 ? (
                    <button
                      type="button"
                      className="control-pill"
                      aria-expanded={parametersOpen}
                      onClick={() => setParametersOpen(!parametersOpen)}
                    >
                      <SlidersHorizontal size={15} />
                      {parametersOpen ? '收起参数' : '调整参数 · ' + controls.length}
                    </button>
                  ) : (
                    !configured &&
                    !!toolControls.length && <div className="quick-parameters">{toolControls}</div>
                  )}
                </div>
                <div className="write-submit">{generate}</div>
              </div>
              {notice}
              {warning}
            </div>
            {(working || previous) && (
              <div className="write-foot">
                {recommendation}
                {working && routeNote}
                <span className="fill" />
                {!!prompt && <span className="numeric">{prompt.length} 字</span>}
                {!!prompt && direction}
                {restore}
                {!isIdle && resetButton}
              </div>
            )}
          </>
        )
      ) : (
        <>
          <div className="composer-head">
            {!free && (
              <IconButton label="返回自由创作" onClick={() => select(FREE)}>
                <ChevronLeft />
              </IconButton>
            )}
            {details}
            <span className="fill" />
            {resetButton}
            <IconButton label="收起创作面板" onClick={hide}>
              <X />
            </IconButton>
          </div>
          {anchor && (
            <div className="anchor-summary">
              <Picture url={anchor.asset.url} alt="当前底图" />
              <div>
                <strong className="ellipsis">{anchor.title || '所选图层'}</strong>
                <small>
                  {free ? '参考图' : '底图'} · {anchor.asset.width} × {anchor.asset.height}
                </small>
              </div>
              <span className="fill" />
              {covered && (
                <button
                  type="button"
                  className="text-action"
                  onClick={() => change({ [covered]: null, [MASK]: null })}
                >
                  更换底图
                </button>
              )}
            </div>
          )}
          <div ref={scroller} className="compose-fields">
            {!!editControls.length && <div className="parameter-grid">{editControls}</div>}
            {draft.name && (
              <div className="preset-info">
                {draft.cover && <Picture url={draft.cover} alt={draft.name} />}
                <div>
                  <small>已载入配方</small>
                  <b className="ellipsis">{draft.name}</b>
                </div>
              </div>
            )}
            {notice}
            {promptField && (
              <Labeled title={promptField.label} className="prompt-area" extra={direction}>
                <div className="prompt-shell">
                  {promptBox}
                  <div className="prompt-tools">
                    {optimizeButton}
                    {undo}
                    <span className="fill" />
                    {expand}
                  </div>
                </div>
                {recommendation}
              </Labeled>
            )}
            {referenceFields}
            {restore}
            <div className="compose-divider" />
            {modelPicker}
            {toolControls.length > 0 && (
              <div className={'parameter-grid' + (free ? ' free' : '')}>{toolControls}</div>
            )}
          </div>
          <div className="composer-foot">
            {warning}
            {routeNote}
            {generate}
          </div>
        </>
      )}
      {review && (
        <PromptReview
          {...review}
          close={() => setReview(undefined)}
          accept={(v) => {
            if ((snapshot().drafts[pid] ?? initial) !== review.draft) {
              notify('内容已变更，已保留最新草稿。')
              setReview(undefined)
              return
            }
            editDraft(pid, {
              values: { ...draft.values, prompt: v },
              undo: review.existing ? draft.undo : prompt,
            })
            setReview(undefined)
            setError('')
          }}
        />
      )}
      {drag && <div className="drag-cover">松开以添加图片</div>}
    </section>
  )
}
