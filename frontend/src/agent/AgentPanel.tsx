import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { useQuery } from '@tanstack/react-query'
import {
  ArrowUpRight,
  BookOpen,
  Frame,
  Globe2,
  LoaderCircle,
  MessagesSquare,
  RotateCcw,
  X,
} from 'lucide-react'
import type { BoardDocument } from '../canvas/document'
import type { CanvasNode, Project } from '../types'
import { cache } from '../core/cache'
import { errorMessage } from '../core/util'
import { IconButton } from '../ui/common'
import { agent, type Message, type Turn, type Reference, type Attachment, type Plan } from './client'
import { AgentComposer, type Editor } from './Composer'
import { Answer, CopyText, PlanView, ProgressLog, UserMessage } from './Reply'
import './agent.css'

const prompts = [
  [Frame, '看图提建议', '这张图哪里最影响阅读？保留现有风格，给我两个具体的排版建议。先不出图。'],
  [
    BookOpen,
    '想三个方向',
    '为书店做年度购书报告 H5，只有书名、作者、分类和购买数量。请给 3 个简短的创意方向，先不出图。',
  ],
  [
    Globe2,
    '联网找案例',
    '联网找两个真实的高校双选会案例，附链接。沿用原有流程，给三个年轻化的设计方向，先不出图。',
  ],
] as const

type Activity = { steps: string[]; started: number; elapsed?: number }
type Props = {
  project: Project
  doc: BoardDocument
  active: boolean
  selected: CanvasNode[]
  editorRef: RefObject<Editor>
  marking: boolean
  toggleMark: () => void
  close: () => void
  onReferences: (refs: Reference[]) => void
  locate: (ref: Reference, mark?: number) => void
}

export function AgentPanel({
  project,
  doc,
  active,
  selected,
  editorRef,
  marking,
  toggleMark,
  close,
  onReferences,
  locate,
}: Props) {
  const pid = project.id
  const key = ['agent-history', pid]
  const [pending, setPending] = useState<Message>()
  const [progress, setProgress] = useState<Record<string, Activity>>({})
  const [error, setError] = useState('')
  const [confirm, setConfirm] = useState(false),
    [clearing, setClearing] = useState(false)
  const request = useRef<AbortController>()
  const scroll = useRef<HTMLDivElement>(null),
    follow = useRef(true)
  const history = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => agent.history(pid, signal),
    enabled: active && !pending && !clearing,
    refetchOnWindowFocus: false,
    refetchOnMount: 'always',
  })
  const messages = history.data || []
  useEffect(() => () => request.current?.abort(), [])
  useLayoutEffect(() => {
    const el = scroll.current
    if (active && el && follow.current) {
      // Keep the start of a long reply visible when the user is following along.
      const reply = el.querySelector<HTMLElement>('.ag-response:last-child')
      if (reply && !pending) el.scrollTop = reply.offsetTop - 14
      else el.scrollTop = el.scrollHeight
    }
  }, [active, pending, messages.length, progress])

  async function send(turn: Turn, attachments: Attachment[]) {
    if (request.current || clearing) return false
    const controller = new AbortController()
    request.current = controller
    const rid = turn.client_request_id
    const msg: Message = {
      id: 'user-' + rid,
      client_request_id: rid,
      role: 'user',
      content: turn.message,
      attachments,
      references: turn.references,
      plan_card: null,
    }
    setError('')
    setConfirm(false)
    follow.current = true
    setPending(msg)
    const started = Date.now()
    const steps: string[] = []
    const update = (elapsed?: number) =>
      setProgress((prev) => ({ ...prev, [rid]: { steps: [...steps], started, elapsed } }))
    update()
    try {
      await cache.cancelQueries({ queryKey: key })
      if (turn.references.length) {
        steps.push('正在核对画布引用')
        update()
        await doc.flush()
        if (doc.get().phase !== 'saved') throw new Error('请先处理画布保存问题，再发送引用。')
      }
      let content = '',
        mid = ''
      let plan: Plan | null = null
      await agent.chat(
        pid,
        turn,
        (e) => {
          if (e.event === 'status') {
            steps.push(e.data.label)
            update()
          } else if (e.event === 'delta') content += e.data.text
          else if (e.event === 'plan_card') plan = e.data.plan
          else if (e.event === 'done') mid = e.data.message_id
        },
        controller.signal,
      )
      if (!mid || !content) throw new Error('回复不完整，请重新发送。')
      update(Date.now() - started)
      const assistant: Message = {
        id: mid,
        role: 'assistant',
        client_request_id: rid,
        content,
        references: [],
        attachments: [],
        plan_card: plan,
      }
      cache.setQueryData<Message[]>(key, (prev) => [
        ...(prev || []).filter((m) => m.client_request_id !== rid),
        msg,
        assistant,
      ])
      if (marking) toggleMark()
      return true
    } catch (e) {
      if (!controller.signal.aborted) setError(errorMessage(e))
      return false
    } finally {
      request.current = undefined
      setPending(undefined)
    }
  }

  async function reset() {
    if (clearing || pending) return
    setClearing(true)
    setError('')
    try {
      await cache.cancelQueries({ queryKey: key })
      await agent.reset(pid)
      cache.setQueryData(key, [])
      setProgress({})
      editorRef.current?.clear()
      setConfirm(false)
      follow.current = true
    } catch (e) {
      setError(errorMessage(e))
    } finally {
      setClearing(false)
    }
  }
  const busy = !!pending || clearing || history.isPending || !history.data
  return (
    <aside hidden={!active} className="ag-panel" data-pending={!!pending} aria-label="画布设计助手">
      <div className="ag-title">
        <MessagesSquare size={17} />
        <strong>设计助手</strong>
        <span className="fill" />
        <IconButton label="重置当前对话" disabled={busy} onClick={() => setConfirm(!confirm)}>
          <RotateCcw />
        </IconButton>
        <IconButton label="收起设计助手" onClick={close}>
          <X />
        </IconButton>
      </div>
      {confirm && (
        <div className="ag-confirm">
          清空这个项目的本机对话和助手附件？画布、任务和云端记录会保留。
          <div className="row">
            <button className="btn small" onClick={() => setConfirm(false)}>
              取消
            </button>
            <button className="btn small dark" disabled={clearing} onClick={() => void reset()}>
              清空本机对话
            </button>
          </div>
        </div>
      )}
      <div
        className="ag-log"
        ref={scroll}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 55
        }}
      >
        {history.isPending && <LoaderCircle size={18} className="spin" />}
        {history.isError && (
          <div role="alert">
            {errorMessage(history.error)}{' '}
            <button className="text-action" onClick={() => void history.refetch()}>
              重试
            </button>
          </div>
        )}
        {history.isSuccess && !messages.length && !pending && (
          <section className="ag-start">
            <h2>想从哪儿开始？</h2>
            <p>点选画布上的图片，或直接聊聊你的设计需求。</p>
            {prompts.map(([Icon, title, text], i) => (
              <button
                key={title}
                onClick={() => {
                  if (i === 0 && selected.length === 1) editorRef.current?.insert(selected[0])
                  editorRef.current?.append(text)
                }}
              >
                <Icon size={16} />
                {title}
                <span className="fill" />
                <ArrowUpRight size={14} />
              </button>
            ))}
            <small>
              发送后，消息、引用的图片和附件会交给已配置的 Dify 应用处理。联网查找案例时请避免包含客户机密。
            </small>
          </section>
        )}
        {messages.map((m) => {
          if (m.role === 'user') return <UserMessage key={m.id} message={m} locate={locate} />
          const activity = progress[m.client_request_id],
            plan = m.plan_card
          return (
            <article key={m.id} className="ag-response">
              {activity && <ProgressLog {...activity} />}
              {plan ? (
                <PlanView
                  key={plan.plan_id + plan.status}
                  plan={plan}
                  project={project}
                  doc={doc}
                  refresh={() => void history.refetch()}
                />
              ) : (
                <>
                  <Answer text={m.content} />
                  <CopyText text={m.content} />
                </>
              )}
            </article>
          )
        })}
        {pending && (
          <>
            <UserMessage message={pending} locate={locate} />
            {progress[pending.client_request_id] && <ProgressLog {...progress[pending.client_request_id]} />}
          </>
        )}
      </div>
      {error && (
        <div className="ag-failure" role="alert">
          {error}
          <IconButton label="关闭错误" onClick={() => setError('')}>
            <X />
          </IconButton>
        </div>
      )}
      <AgentComposer
        pid={pid}
        ref={editorRef}
        busy={busy || confirm}
        selected={selected}
        marking={marking}
        toggleMark={toggleMark}
        onReferences={onReferences}
        onSend={send}
      />
    </aside>
  )
}
