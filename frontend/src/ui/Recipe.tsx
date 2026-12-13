import { useLayoutEffect, useRef, useState } from 'react'
import { Copy, Maximize2, ChevronUp, ChevronDown } from 'lucide-react'
import type { Inputs } from '../api'
import type { Task, Asset } from '../types'
import { open, copy } from '../core/session'
import { engineNames, paramLabels, printable } from '../core/util'
import { imageIds, raw } from '../studio/form'
import { Picture, IconButton, Dialog } from './common'
export function Params({ values }: { values: Inputs }) {
  const entries = Object.entries(values).filter(
    ([key, v]) => v != null && v !== '' && key !== 'prompt' && !/(?:_asset_ids?|_image)$/.test(key),
  )
  if (!entries.length) return null
  return (
    <dl className="pairs">
      {entries.map(([k, v]) => (
        <div key={k}>
          <dt>{paramLabels[k] ?? k}</dt>
          <dd>{printable(v)}</dd>
        </div>
      ))}
    </dl>
  )
}
export function PromptText({
  prompt,
  title = '提示词',
  inline = false,
}: {
  prompt?: string | null
  title?: string
  inline?: boolean
}) {
  const [expanded, setExpand] = useState(false)
  const panel = useRef<HTMLDivElement>(null)
  const previous = useRef<{ reader: HTMLElement; top: number }>()
  useLayoutEffect(() => {
    const node = panel.current
    if (!inline || !node) return
    if (!expanded) {
      if (previous.current) previous.current.reader.scrollTop = previous.current.top
      previous.current = undefined
      return
    }
    // Only move the text rail. The image, filmstrip and decision stay put.
    const reader = node.closest<HTMLElement>('.vault-info')
    if (
      reader &&
      reader.scrollHeight > reader.clientHeight &&
      getComputedStyle(reader).overflowY !== 'visible'
    ) {
      previous.current = { reader, top: reader.scrollTop }
      reader.scrollTop += node.getBoundingClientRect().top - reader.getBoundingClientRect().top - 10
    }
    const escape = (event: KeyboardEvent) => {
      if (
        event.key !== 'Escape' ||
        event.isComposing ||
        event.defaultPrevented ||
        document.querySelector('dialog[open],[role="listbox"],[role="menu"]')
      )
        return
      event.preventDefault()
      setExpand(false)
      node.querySelector<HTMLButtonElement>('[aria-expanded]')?.focus({ preventScroll: true })
    }
    document.addEventListener('keydown', escape)
    return () => document.removeEventListener('keydown', escape)
  }, [expanded, inline])
  return prompt ? (
    <div
      ref={panel}
      className={
        'prompt-text' + (inline && prompt.length > 64 ? (expanded ? ' prompt-open' : ' prompt-fold') : '')
      }
    >
      <header className="row between">
        <strong>
          {title}
          {inline && expanded ? ' · ' + prompt.length + ' 字符' : ''}
        </strong>
        <span className="fill" />
        {prompt.length > 64 && (
          <button
            className="text-action"
            aria-expanded={inline ? expanded : undefined}
            onClick={() => setExpand(!expanded)}
          >
            {inline ? (
              expanded ? (
                <ChevronUp size={14} />
              ) : (
                <ChevronDown size={14} />
              )
            ) : (
              <Maximize2 size={13} />
            )}
            {inline ? (expanded ? '收起' : '展开全文') : '查看全文'}
          </button>
        )}
        <IconButton label="复制提示词" onClick={() => void copy(prompt)}>
          <Copy size={15} />
        </IconButton>
      </header>
      <p>{prompt}</p>
      {expanded && !inline && (
        <Dialog
          title={title + ' · ' + prompt.length + ' 字符'}
          className="prompt-reader"
          onClose={() => setExpand(false)}
        >
          <div className="dialog-content">{prompt}</div>
          <footer className="dialog-foot">
            <button className="btn" onClick={() => void copy(prompt)}>
              <Copy />
              复制提示词
            </button>
            <button className="btn dark" onClick={() => setExpand(false)}>
              返回
            </button>
          </footer>
        </Dialog>
      )}
    </div>
  ) : null
}
export function Refs({
  items,
  restricted = false,
}: {
  items: { url: string; role: string }[]
  restricted?: boolean
}) {
  if (!items.length) return null
  return (
    <div className="recipe-refs">
      {items.map((ref, i) => (
        <button key={i} onClick={() => openRestricted(ref.url, ref.role, restricted)}>
          <Picture url={ref.url} alt={ref.role} restricted={restricted} />
          <small>{ref.role}</small>
        </button>
      ))}
    </div>
  )
}
function openRestricted(url: string, title: string, restricted: boolean) {
  open({ kind: 'preview', url, title, restricted })
}
export function TaskRecipe({ task, assets }: { task: Task; assets: Asset[] }) {
  const v = task.effective_inputs
  const refs = imageIds(v, true).map((id, i) => {
    const asset = assets.find((a) => a.id === id)
    return {
      url: asset?.url || '/api/v1/assets/' + encodeURIComponent(id) + '/file',
      role:
        asset?.kind === 'mask'
          ? '遮罩'
          : v.base_image_asset_id === id
            ? '原图'
            : v.style_image_asset_id === id
              ? '风格图'
              : '参考图 ' + (i + 1),
    }
  })
  const prompt = raw(task.inputs.prompt ?? v.prompt)
  return (
    <>
      <PromptText prompt={prompt} />
      {task.submitted_prompt && task.submitted_prompt !== prompt && (
        <details>
          <summary>实际提交的提示词</summary>
          <PromptText title="引擎输入" prompt={task.submitted_prompt} />
        </details>
      )}
      <Refs items={refs} />
      <Params
        values={{
          执行渠道: engineNames[task.execution_mode],
          模型: task.model_id,
          工作流: task.workflow_code,
          ...v,
        }}
      />
      {Object.keys(task.cost_info).length > 0 && (
        <details>
          <summary>任务用量</summary>
          <Params values={task.cost_info} />
        </details>
      )}
    </>
  )
}
