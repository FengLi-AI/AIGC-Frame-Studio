import { useEffect, useRef, useState, type ReactNode } from 'react'
import { Check, ChevronDown, Clipboard, ExternalLink, LoaderCircle, Paperclip } from 'lucide-react'
import { useHealth, mergeTask } from '../core/cache'
import { notify } from '../core/session'
import { errorMessage, uid } from '../core/util'
import type { BoardDocument } from '../canvas/document'
import type { Project } from '../types'
import { agent, type Message, type Plan, type PlanItem, type Reference } from './client'
import { ReferenceChip } from './Composer'

type Locate = (ref: Reference, mark?: number) => void

export function UserMessage({ message, locate }: { message: Message; locate: Locate }) {
  const elements: ReactNode[] = []
  let pos = 0
  for (const m of message.content.matchAll(/【图\s*(\d+)(?:\s*·\s*标记\s*(\d+))?】/g)) {
    const ref = message.references[Number(m[1]) - 1]
    if (!ref) continue
    elements.push(
      message.content.slice(pos, m.index),
      <ReferenceChip
        key={m.index}
        reference={ref}
        index={Number(m[1])}
        mark={Number(m[2]) || undefined}
        locate={locate}
      />,
    )
    pos = m.index! + m[0].length
  }
  return (
    <section className="ag-user">
      {message.attachments.map((f) => (
        <div className="ag-file" key={f.attachment_id}>
          {f.preview_url ? <img src={f.preview_url} alt="" /> : <Paperclip size={13} />}
          <span className="ellipsis">{f.filename}</span>
        </div>
      ))}
      {elements}
      {message.content.slice(pos)}
      {message.references.flatMap((r) =>
        r.markers
          .filter((m) => m.label)
          .map((m) => (
            <small key={m.index}>
              标记 {m.index} · {m.label}
            </small>
          )),
      )}
    </section>
  )
}

// Render only the small Markdown subset produced by the validated Chatflow.
// No remote images, HTML or non-HTTP link schemes are inserted into the page.
const links = /\[([^\]\n]{1,240})\]\((https?:\/\/[^\s<>"()]+)\)/gi
function formatted(line: string) {
  const parts: ReactNode[] = []
  let pos = 0
  for (const match of line.matchAll(/\*\*([^*\n]+)\*\*|\[([^\]\n]{1,240})\]\((https?:\/\/[^\s<>"()]+)\)/gi)) {
    parts.push(line.slice(pos, match.index))
    parts.push(
      match[1] ? (
        <strong key={match.index}>{match[1]}</strong>
      ) : (
        <a href={match[3]} key={match.index} rel="noopener noreferrer" target="_blank">
          {match[2]}
        </a>
      ),
    )
    pos = match.index! + match[0].length
  }
  return (
    <>
      {parts}
      {line.slice(pos)}
    </>
  )
}

export function Answer({ text }: { text: string }) {
  const lines = text.split('\n')
  const refs = lines.findIndex(
    (line) =>
      /^\s*(?:\*\*)?(?:参考(?:来源|资料|案例)?|来源)(?:\*\*)?[\s：:]/.test(line) && line.includes('](http'),
  )
  const sources = refs === -1 ? [] : [...lines[refs].matchAll(links)]
  return (
    <div className="ag-prose">
      {lines.map((line, i) => {
        if (i === refs && sources.length) return null
        if (!line.trim()) return null
        if (/^---+$/.test(line)) return <hr key={i} />
        const title = /^#{1,5} /.test(line)
        return (
          <p key={i} className={(title ? 'ag-heading ' : '') + (!i || lines[i - 1].trim() ? '' : 'ag-break')}>
            {formatted(line.replace(/^#{1,5} /, '').replace(/^[-*] /, '• '))}
          </p>
        )
      })}
      {!!sources.length && (
        <details className="ag-sources">
          <summary>
            <ExternalLink size={13} />
            {sources.length} 个参考来源
            <ChevronDown size={13} />
          </summary>
          {sources.map((r, i) => (
            <a key={i} target="_blank" rel="noopener noreferrer" href={r[2]}>
              {r[1]} <ExternalLink size={11} />
            </a>
          ))}
        </details>
      )}
    </div>
  )
}

export function ProgressLog({
  steps,
  started,
  elapsed,
}: {
  steps: string[]
  started: number
  elapsed?: number
}) {
  const [now, setTime] = useState(Date.now())
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLOListElement>(null)
  const follow = useRef(true)
  const running = elapsed === undefined
  useEffect(() => {
    if (!running) return
    const timer = setInterval(() => setTime(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [running])
  useEffect(() => {
    if (ref.current && follow.current) ref.current.scrollTop = ref.current.scrollHeight
  }, [steps.length])
  if (!steps.length && !running) return null
  return (
    <div className="ag-activity">
      <button
        type="button"
        className="row"
        aria-expanded={running || open}
        disabled={running}
        onClick={() => setOpen(!open)}
      >
        {running ? <LoaderCircle size={13} className="spin" /> : <Check size={13} />}
        {running ? '正在处理' : '处理完成'} · {Math.max(0, Math.round((elapsed ?? now - started) / 1000))} 秒
        {!running && <ChevronDown size={13} />}
      </button>
      {(running || open) && (
        <ol
          ref={ref}
          role="log"
          onScroll={(e) => {
            const el = e.currentTarget
            follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 10
          }}
        >
          {steps.map((step, i) => (
            <li key={i}>{step}</li>
          ))}
        </ol>
      )}
    </div>
  )
}

export function PlanView({
  project,
  doc,
  plan,
  refresh,
}: {
  project: Project
  doc: BoardDocument
  plan: Plan
  refresh: () => void
}) {
  const [items, set] = useState(plan.items)
  const [working, setWorking] = useState(false)
  const [review, setReview] = useState(false)
  const [error, setError] = useState('')
  const requestId = useRef(uid('plan'))
  const lock = useRef(false)
  const selected = items.filter((i) => i.enabled)
  const total = selected.reduce((s, i) => s + i.batch_size, 0)
  const health = useHealth()
  const trial = plan.trial_workflow
  const mock = !trial && health.data?.mode === 'mock'
  const paid = !!trial && health.data?.mode === 'live'
  const sent = plan.status === 'executed'
  function change(item: PlanItem, patch: Partial<PlanItem>) {
    set(items.map((i) => (i.id === item.id ? { ...i, ...patch } : i)))
    setReview(false)
    setError('')
  }
  async function execute() {
    if (lock.current || !total || sent || (!mock && !paid)) return
    if (!review) {
      setReview(true)
      return
    }
    lock.current = true
    setWorking(true)
    setError('')
    try {
      await doc.flush()
      if (doc.get().phase !== 'saved') throw new Error('请先处理画布保存问题。')
      const receipt = await agent.execute(project.id, plan.plan_id, requestId.current, selected, trial)
      for (const { task, group_label } of receipt.tasks) {
        doc.reserve(task, task.execution_mode === 'mock' ? '模拟 · ' + group_label : group_label)
        mergeTask(task)
      }
      const slots = doc.get().slots.filter((s) => receipt.tasks.some((e) => e.task.id === s.task))
      if (slots.length) doc.focus(slots)
      refresh()
      notify(
        paid
          ? '已向 RunningHub 提交 1 张图，请在画布查看。'
          : '已提交 ' + total + ' 张模拟预览，请在画布查看。',
      )
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setWorking(false)
      lock.current = false
    }
  }
  return (
    <section className="ag-plan">
      <small>
        {project.name} · {sent ? (trial ? '已提交真实生图' : '已提交模拟预览') : '出图草案'}
      </small>
      <h3>{plan.plan_title}</h3>
      {items.map((i) => (
        <fieldset key={i.id} disabled={working || sent}>
          <label className="row">
            {!sent && !trial && (
              <input
                type="checkbox"
                aria-label={'选择 ' + i.title}
                checked={i.enabled}
                onChange={(e) => change(i, { enabled: e.target.checked })}
              />
            )}
            <strong>{i.title}</strong>
          </label>
          {i.enabled && (
            <>
              <div className="ag-channel">
                {trial && 'RunningHub ' + trial + ' · '}
                {plan.channel_names[i.id]}
              </div>
              {i.reference_node_ids.map((nid) => {
                const ref = doc
                  .get()
                  .nodes.find((n) => n.id === nid && plan.reference_assets?.[nid] === n.asset_id)
                return (
                  <span className="ag-file" key={nid}>
                    {ref ? (
                      <>
                        <img src={'/api/v1/assets/' + encodeURIComponent(ref.asset_id) + '/file'} alt="" />
                        {ref.title}
                      </>
                    ) : (
                      '原素材不可用'
                    )}
                  </span>
                )
              })}
              <p>{i.purpose}</p>
              {sent || trial ? (
                <p>
                  {i.aspect_ratio} · {i.batch_size} 张
                </p>
              ) : (
                <>
                  <div className="ag-params">
                    <label>
                      画幅
                      <select
                        aria-label={'画幅 ' + i.title}
                        value={i.aspect_ratio}
                        onChange={(e) => change(i, { aspect_ratio: e.target.value })}
                      >
                        {(i.template_id === 'graphic_asset_icon'
                          ? ['1:1']
                          : [...new Set(['1:1', '3:4', '16:9', '9:16', '16:10', i.aspect_ratio])]
                        ).map((s) => (
                          <option key={s}>{s}</option>
                        ))}
                      </select>
                    </label>
                    <label>
                      数量
                      <select
                        aria-label={'数量 ' + i.title}
                        value={i.batch_size}
                        onChange={(e) => change(i, { batch_size: Number(e.target.value) })}
                      >
                        {[1, 2, 3, 4].map((n) => (
                          <option key={n} value={n}>
                            {n} 张
                          </option>
                        ))}
                      </select>
                    </label>
                  </div>
                </>
              )}
              <details>
                <summary>{sent || trial ? '查看提示词' : '调整提示词'}</summary>
                <textarea
                  aria-label={'提示词 ' + i.title}
                  readOnly={sent || !!trial}
                  rows={5}
                  maxLength={4000}
                  value={i.prompt}
                  onChange={(e) => change(i, { prompt: e.target.value })}
                />
                <small>{i.route_reason}</small>
              </details>
            </>
          )}
        </fieldset>
      ))}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {sent ? (
        <>
          {!trial && <small>模拟图仅验证画布回填，不会实际重绘。</small>}
          <button
            className="btn small"
            onClick={() => {
              const state = doc.get()
              const result = state.nodes.filter(
                (n) => n.task_id && plan.executed_task_ids.includes(n.task_id),
              )
              const slots = state.slots.filter((s) => plan.executed_task_ids.includes(s.task))
              if (result.length || slots.length) doc.focus(result.length ? result : slots)
              else notify('结果暂不在画布中，可在生成历史查看任务。')
            }}
          >
            在画布查看
          </button>
        </>
      ) : mock || paid ? (
        <>
          <small>
            {paid
              ? '仅本项目单张实测。确认后将消耗 RunningHub 额度。'
              : review
                ? '目标画布「' + project.name + '」，仅生成本机占位图。'
                : '模拟预览不会调用付费生图渠道。'}
          </small>
          <div className="row">
            {review && (
              <button className="text-action" disabled={working} onClick={() => setReview(false)}>
                取消
              </button>
            )}
            <button
              className={'btn small ' + (review ? 'primary' : 'dark')}
              disabled={working || !total || selected.some((i) => !i.prompt.trim())}
              onClick={() => void execute()}
            >
              {working
                ? '提交中…'
                : (review ? (paid ? '确认付费生成' : '确认模拟预览') : '核对计划') + ' · ' + total + ' 张'}
            </button>
          </div>
        </>
      ) : (
        <small>当前仅支持模拟验证。真实模式下可复制提示词，在创作面板手动操作。</small>
      )}
    </section>
  )
}

export function CopyText({ text }: { text: string }) {
  const [copied, set] = useState(false)
  return (
    <button
      type="button"
      className="text-action ag-copy"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text)
          set(true)
          setTimeout(() => set(false), 1600)
        } catch {
          notify('未能复制，请选中正文手动复制。', true)
        }
      }}
    >
      {copied ? <Check size={12} /> : <Clipboard size={12} />}
      {copied ? '已复制' : '复制'}
    </button>
  )
}
