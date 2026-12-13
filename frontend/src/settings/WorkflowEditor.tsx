import { useEffect, useRef, useState } from 'react'
import { ArrowLeft, ArrowUpRight, ImagePlus, PenLine, Eye, ScanLine } from 'lucide-react'
import type { Template } from '../types'
import { api } from '../api'
import { open, protectSettings, useUnsavedSettings } from '../core/session'
import { errorMessage } from '../core/util'
import { Labeled, Picture, Select, Segments, useJob } from '../ui/common'
import { workflowCover } from '../studio/workflows'
import { SaveLine } from './Shared'
import { GraphPicker } from './GraphPicker'
import { WorkflowFields } from './WorkflowFields'
import {
  localComfy,
  parseGraph,
  resizeExample,
  sourceLabel,
  validateForm,
  type WorkflowSpec,
} from './workflowSpec'

const choices: { label: string; value: WorkflowSpec['execution_mode'] }[] = [
  { value: 'runninghub_workflow', label: 'RunningHub 工作流' },
  { value: 'runninghub_webapp', label: 'RunningHub 应用' },
  { value: 'comfyui', label: 'ComfyUI 直连' },
]
const categories: { label: string; value: Template['category'] }[] = [
  { value: 'spatial', label: '空间设计' },
  { value: 'graphic', label: '平面设计' },
  { value: 'refine', label: '改图与精修' },
]

async function thumbnail(file: File) {
  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 20 * 1024 ** 2)
    throw new Error('封面请选择不超过 20 MB 的 JPG、PNG 或 WebP。')
  const image = await createImageBitmap(file)
  try {
    const canvas = document.createElement('canvas')
    canvas.width = 640
    canvas.height = 360
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = '#f4f4f2'
    ctx.fillRect(0, 0, 640, 360)
    const ratio = Math.max(640 / image.width, 360 / image.height)
    const w = image.width * ratio,
      h = image.height * ratio
    ctx.drawImage(image, (640 - w) / 2, (360 - h) / 2, w, h)
    for (const quality of [0.87, 0.76, 0.66, 0.5]) {
      const src = canvas.toDataURL('image/jpeg', quality)
      if (src.length <= 200000) return src
    }
    throw new Error('封面过大，请更换一张图片。')
  } finally {
    image.close()
  }
}

type Props = { initial: WorkflowSpec; template?: Template; cancel: () => void; done: (t: Template) => void }
export default function WorkflowEditor({ initial, template, cancel, done }: Props) {
  const [data, setData] = useState(initial)
  const [preview, previewing] = useState(false)
  const [error, setError] = useState('')
  const [graph, setGraph] = useState(initial.graph)
  const cover = useRef<HTMLInputElement>(null)
  const name = useRef<HTMLInputElement>(null)
  const { busy, run } = useJob()
  const dirty = data !== initial || graph !== initial.graph
  useUnsavedSettings(dirty)
  const direct = data.execution_mode === 'comfyui'
  const keep = data.execution_mode === 'preserve'
  const patch = (p: Partial<WorkflowSpec>) => {
    setData((old) => ({ ...old, ...p }))
    setError('')
  }
  useEffect(() => {
    name.current?.focus({ preventScroll: true })
  }, [])
  const published = data.fields.filter((f) => f.visible).length
  const coverUrl = data.cover_url || (template ? workflowCover({ ...template, cover_url: '' }) : '')
  function submit() {
    setError('')
    void run(
      async () => {
        const spec = validateForm({ ...data, graph })
        const result = await api.publishWorkflow(spec, template?.id)
        done(result)
      },
      (e) => setError(errorMessage(e)),
    )
  }
  function example() {
    const apply = () =>
      void run(
        async () => {
          const response = await fetch('/examples/board-resize.api.json')
          if (!response.ok) throw new Error('示例文件缺失，请重新构建前端。')
          const spec = resizeExample(parseGraph(await response.text()))
          setGraph(spec.graph)
          setData(spec)
          setError('')
          previewing(false)
        },
        (e) => setError(errorMessage(e)),
      )
    if (dirty)
      open({
        kind: 'confirm',
        title: '载入接入示例？',
        message: '当前未保存的表单将替换为展板尺寸适配示例。',
        action: '替换表单',
        confirm: apply,
      })
    else apply()
  }
  return (
    <form
      className="setting-stack workflow-editor"
      noValidate
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy) submit()
      }}
    >
      <div className="wf-scroll scroll">
        <div className="wf-page setting-stack">
          <div className="between wf-toolbar">
            <button type="button" className="text-action" onClick={() => protectSettings(cancel)}>
              <ArrowLeft size={15} />
              所有工作流
            </button>
            {!template && (
              <button type="button" className="text-action" onClick={example} disabled={busy}>
                <ScanLine size={15} />
                载入尺寸适配示例
              </button>
            )}
          </div>
          <fieldset className="setting-block" disabled={busy}>
            <h3>{template ? '编辑工作流' : '新增工作流'}</h3>
            <div className="wf-identity">
              <div className="wf-picture">
                <button
                  className="wf-cover"
                  type="button"
                  aria-label="选择工作流封面"
                  onClick={() => cover.current?.click()}
                >
                  {coverUrl && <Picture url={coverUrl} alt="" />}
                  <span>
                    <ImagePlus size={16} />
                    {coverUrl ? '更换封面' : '上传封面'}
                  </span>
                </button>
                <input
                  type="file"
                  hidden
                  aria-label="工作流封面文件"
                  accept="image/jpeg,image/png,image/webp"
                  ref={cover}
                  onChange={(e) => {
                    const f = e.target.files?.[0]
                    e.target.value = ''
                    if (f)
                      void run(
                        async () => patch({ cover_url: await thumbnail(f) }),
                        (e) => setError(errorMessage(e)),
                      )
                  }}
                />
                {data.cover_url ? (
                  <button type="button" className="text-action" onClick={() => patch({ cover_url: '' })}>
                    使用默认封面
                  </button>
                ) : (
                  <small>建议 16:9 横图</small>
                )}
              </div>
              <div className="wf-details">
                <div className="wf-grid">
                  <Labeled title="工作流名称">
                    <input
                      ref={name}
                      aria-label="工作流名称"
                      placeholder="如展厅灯光微调"
                      maxLength={48}
                      value={data.name}
                      onChange={(e) => patch({ name: e.target.value })}
                    />
                  </Labeled>
                  <Labeled title="设计方向">
                    <Select
                      label="设计方向"
                      value={data.category}
                      options={categories}
                      onChange={(category) => patch({ category })}
                    />
                  </Labeled>
                </div>
                <Labeled title="使用说明">
                  <input
                    aria-label="使用说明"
                    value={data.description}
                    maxLength={260}
                    placeholder="告诉设计师要准备什么，能得到什么"
                    onChange={(e) => patch({ description: e.target.value })}
                  />
                </Labeled>
              </div>
            </div>
          </fieldset>
          <fieldset className="setting-block" disabled={busy}>
            <h3>接入方式</h3>
            <div className={keep ? '' : 'wf-grid'}>
              <Labeled title="执行渠道">
                <Select
                  label="执行渠道"
                  options={
                    initial.execution_mode === 'preserve'
                      ? [{ value: 'preserve', label: '保留当前绑定与表单' }, ...choices]
                      : choices
                  }
                  value={data.execution_mode}
                  onChange={(mode) => {
                    if (mode === data.execution_mode) return
                    const target =
                      mode === 'preserve'
                        ? ''
                        : mode === 'comfyui'
                          ? initial.execution_mode === mode
                            ? initial.target
                            : localComfy
                          : data.execution_mode.startsWith('runninghub')
                            ? data.target
                            : template?.runninghub_id?.startsWith('YOUR_')
                              ? ''
                              : template?.runninghub_id || ''
                    patch({
                      execution_mode: mode,
                      target,
                      output_node: mode === 'comfyui' ? initial.output_node : '',
                    })
                  }}
                />
              </Labeled>
              {!keep && (
                <Labeled title={sourceLabel(data.execution_mode)}>
                  <input
                    aria-label={sourceLabel(data.execution_mode)}
                    value={data.target}
                    spellCheck={false}
                    autoComplete="off"
                    maxLength={256}
                    placeholder={direct ? localComfy : '填入已部署的 ID'}
                    onChange={(e) => patch({ target: e.target.value })}
                  />
                </Labeled>
              )}
            </div>
            {keep ? (
              <p>只更新工作流信息。需要更改设计师可以调节的参数时，请在上方选择具体的执行渠道。</p>
            ) : (
              <>
                {initial.execution_mode === 'preserve' && (
                  <div className="setting-note">
                    保存后将用这条工作流替换原绑定。原来的分支规则不再执行，历史作品仍保留。
                  </div>
                )}
                {direct ? (
                  <p>
                    默认连接本机 ComfyUI。团队服务请先在后端设置 AIGC_COMFYUI_SERVERS。请勿在节点中写入密钥。
                  </p>
                ) : (
                  <p>
                    部署及连线由 RunningHub 管理。只保存下方选中的输入，服务密钥在「RunningHub
                    与服务」中设置。
                  </p>
                )}
                <GraphPicker data={data} graph={graph} setGraph={setGraph} patch={patch} />
              </>
            )}
          </fieldset>
          {!keep && (
            <fieldset className="setting-block" disabled={busy}>
              <div className="between wf-toolbar">
                <h3>设计师参数</h3>
                <Segments
                  label="参数视图"
                  value={preview ? 'preview' : 'edit'}
                  options={[
                    { value: 'edit', label: '配置', icon: <PenLine size={14} /> },
                    { value: 'preview', label: '预览', icon: <Eye size={15} /> },
                  ]}
                  onChange={(v) => previewing(v === 'preview')}
                />
              </div>
              {!preview && !!data.fields.length && (
                <p>展开一项可以修改控件、范围与默认值，或设为后台固定值。</p>
              )}
              <WorkflowFields fields={data.fields} change={(fields) => patch({ fields })} preview={preview} />
            </fieldset>
          )}
        </div>
      </div>
      <div className="wf-actions">
        {error && (
          <div role="alert" className="form-error">
            {error}
          </div>
        )}
        <SaveLine busy={busy} disabled={!dirty} label={template ? '保存工作流' : '创建工作流'}>
          <button className="btn small" type="button" disabled={busy} onClick={() => protectSettings(cancel)}>
            取消
          </button>
          {!keep && (
            <small>
              开放 {published} 项 · 固定 {data.fields.length - published} 项
            </small>
          )}
          <span className="fill" />
          {direct && !template && (
            <a className="text-action wf-download" href="/examples/board-resize.api.json" download>
              示例文件 <ArrowUpRight size={14} />
            </a>
          )}
        </SaveLine>
      </div>
    </form>
  )
}
