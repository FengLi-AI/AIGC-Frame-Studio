import { useEffect, useRef, useState, useMemo, useLayoutEffect } from 'react'
import { useStore } from 'zustand'
import {
  ArrowLeft,
  Check,
  ChevronRight,
  Clock3,
  Folder,
  ImagePlus,
  Images,
  Layers3,
  LoaderCircle,
  Map as MapIcon,
  Maximize2,
  MessagesSquare,
  Minimize2,
  Plus,
  RotateCcw,
  Users,
  X,
} from 'lucide-react'
import { ASSET_DRAG_TYPE } from '../core/brand'
import type { Asset, CanvasNode, Project, Task } from '../types'
import {
  useAssets,
  useTaskMonitor,
  usePresets,
  useTemplates,
  useStatuses,
  useProjects,
  refresh,
} from '../core/cache'
import { current, dimensions, formatTime, imageFiles, read, write } from '../core/util'
import { AgentPanel } from '../agent/AgentPanel'
import type { Editor } from '../agent/Composer'
import type { Reference } from '../agent/client'
import { recentDraft } from '../studio/drafts'
import { go, open, notify, setDraft, setSession, snapshot, useSession } from '../core/session'
import { Empty, Failure, Pending, Picture, IconButton, useJob } from '../ui/common'
import { useTeamStyle } from '../studio/actions'
import Composer from '../studio/Composer'
import { taskEngine, problem } from '../studio/taskStatus'
import { Progress, TaskTimer } from '../studio/History'
import { blank, withAnchor, taskDraft, MASK, raw, type Draft } from '../studio/form'
import { FREE, REFINE, titleForTask, workflowName } from '../studio/workflows'
import { ProjectMenu, ProjectSwitcher } from './Projects'
import { documentFor, type BoardDocument } from './document'
import { center, curve } from './geometry'
import { useGestures } from './gestures'
import { Dock, Radar, SaveControl, SelectionTools, Zoom } from './BoardTools'
import './canvas.css'

type Panel = 'layers' | 'assets' | 'tasks' | 'styles' | ''
const panels = [
  { key: 'layers', icon: Layers3, label: '图层' },
  { key: 'assets', icon: Images, label: '项目素材' },
  { key: 'styles', icon: Users, label: '团队模板' },
  { key: 'tasks', icon: Clock3, label: '生成历史' },
] as const
function TeamStyles({ doc, assets, close }: { doc: BoardDocument; assets: Asset[]; close: () => void }) {
  const styles = usePresets(),
    { busy, run } = useJob()
  if (styles.error) return <Failure error={styles.error} retry={styles.refetch} />
  if (styles.isPending) return <Pending />
  if (!styles.data?.length)
    return <Empty title="还没有团队模板" detail="工作流成图可存为风格模板，总监通过后在这里复用。" />
  return (
    <div className="board-styles">
      {styles.data.map((style) => (
        <button
          className="menu-item"
          disabled={busy}
          key={style.id}
          onClick={() =>
            void run(async () => {
              const { nodes, selected } = doc.get()
              const n = selected.length === 1 ? nodes.find((n) => n.id === selected[0]) : null
              const asset = n && assets.find((a) => a.id === n.asset_id)
              const next = await useTeamStyle(
                style,
                doc.pid,
                n && asset ? { nodeId: n.id, asset } : undefined,
              )
              if (!next.source) doc.select([])
              close()
            })
          }
        >
          <Picture url={style.cover_url} lazy />
          <span>
            {style.name}
            <small>
              {style.sub_category} · {style.creator_name}
            </small>
          </span>
        </button>
      ))}
    </div>
  )
}
function Inspector({
  doc,
  mode,
  assets,
  tasks,
  close,
  compose,
}: {
  doc: BoardDocument
  mode: Panel
  assets: Asset[]
  tasks: Task[]
  close: () => void
  compose: () => void
}) {
  const { nodes, selected } = useStore(doc.store)
  const [filter, set] = useState(false)
  const shown = assets.filter((a) => a.kind !== 'mask' && (!filter || a.is_adopted))
  return (
    <aside className="board-overlay inspector">
      <header>
        <h3>{panels.find((p) => p.key === mode)?.label}</h3>
        <span className="fill" />
        {mode === 'assets' && (
          <button type="button" className="text-action" aria-pressed={filter} onClick={() => set(!filter)}>
            {filter ? (
              <>
                <Check size={14} />
                已采用
              </>
            ) : (
              '仅看采用'
            )}
          </button>
        )}
        <IconButton label="关闭面板" onClick={close}>
          <X size={16} />
        </IconButton>
      </header>
      <div className="inspector-body scroll">
        {mode === 'styles' && <TeamStyles doc={doc} assets={assets} close={close} />}
        {mode === 'layers' &&
          (nodes.length ? (
            [...nodes].reverse().map((n) => (
              <button
                className="menu-item"
                key={n.id}
                aria-pressed={selected.includes(n.id)}
                onClick={(e) => {
                  doc.select(e.shiftKey ? [...new Set([...selected, n.id])] : [n.id])
                  doc.panTo(center(n))
                }}
              >
                <Picture url={n.url} alt="" />
                <span className="ellipsis">{n.title}</span>
              </button>
            ))
          ) : (
            <Empty title="还没有图层" icon={<Layers3 />} />
          ))}
        {mode === 'assets' &&
          (shown.length ? (
            <div className="picker-grid">
              {shown.map((a) => (
                <button
                  draggable
                  title="单击或拖动到画布"
                  key={a.id}
                  onClick={() => doc.insert([a])}
                  onDragStart={(e) => {
                    e.dataTransfer.setData(ASSET_DRAG_TYPE, a.id)
                    e.dataTransfer.effectAllowed = 'copy'
                  }}
                >
                  <Picture url={a.url} alt="项目素材" lazy />
                  <small>{dimensions(a)}</small>
                </button>
              ))}
            </div>
          ) : (
            <Empty title={filter ? '没有已采用的图片' : '还没有项目素材'} icon={<Folder />} />
          ))}
        {mode === 'tasks' &&
          (tasks.length ? (
            tasks.map((t) => (
              <article key={t.id} className="board-history">
                <div className="row between">
                  <strong>{titleForTask(t)}</strong>
                  <small>{formatTime(t.created_at)}</small>
                </div>
                {current(t) && (
                  <div className="row">
                    <LoaderCircle size={14} className="spin" />
                    {taskEngine(t)} · <TaskTimer task={t} />
                  </div>
                )}
                {t.candidate_count ? (
                  <button className="btn small" onClick={() => open({ kind: 'pick-result', task: t })}>
                    选择成图 · {t.candidate_count} 张
                  </button>
                ) : (
                  t.status === 'failed' && <span className="error">{problem(t)}</span>
                )}
                <p>{raw(t.inputs.prompt)}</p>
                <div className="board-results">
                  {t.output_assets.map((a) => (
                    <button type="button" onClick={() => open({ kind: 'compare', asset: a })} key={a.id}>
                      <Picture url={a.url} alt="查看成图" lazy />
                    </button>
                  ))}
                </div>
                <button
                  className="text-action"
                  onClick={() => {
                    const draft = taskDraft(t)
                    setDraft(doc.pid, draft, true)
                    doc.select(draft.source && nodes.some((n) => n.id === draft.source) ? [draft.source] : [])
                    compose()
                  }}
                >
                  <RotateCcw size={14} />
                  复用参数
                </button>
              </article>
            ))
          ) : (
            <Empty title="还没有生成记录" icon={<Clock3 />} />
          ))}
      </div>
    </aside>
  )
}
function Board({ project, doc }: { project: Project; doc: BoardDocument }) {
  const pid = project.id
  const assetsQuery = useAssets(pid),
    tasksQuery = useTaskMonitor(pid),
    templates = useTemplates(),
    statuses = useStatuses(pid)
  const assets = assetsQuery.data ?? [],
    tasks = tasksQuery.data ?? []
  const { nodes, edges, viewport: v, slots, phase, error, selected } = useStore(doc.store)
  const stage = useRef<HTMLDivElement>(null),
    file = useRef<HTMLInputElement>(null)
  const [editor, setEditor] = useState(false),
    [panel, setPanel] = useState<Panel>('')
  const [radarPreference, setRadar] = useState<boolean>(),
    [snapping, setSnap] = useState(true),
    [full, setFull] = useState(false)
  const [size, setSize] = useState(doc.size)
  const agentKey = 'frame.agent.' + pid
  const [assistant, setAssistant] = useState(() =>
    read(agentKey, new URLSearchParams(location.search).get('assistant') === '1'),
  )
  const [usedAgent, setUsedAgent] = useState(assistant)
  const [marking, setMarking] = useState(false)
  const [references, setReferences] = useState<Reference[]>([])
  const [highlight, setHighlight] = useState<Reference>()
  const agentInput = useRef<Editor>(null)
  useEffect(() => {
    if (!highlight) return
    const timer = setTimeout(() => setHighlight(undefined), 3000)
    return () => clearTimeout(timer)
  }, [highlight])
  function showAgent(next: boolean) {
    if (next) {
      setUsedAgent(true)
      setEditor(false)
      if (window.innerWidth < 1080) setPanel('')
    }
    setMarking(false)
    setAssistant(next)
    write(agentKey, next)
  }
  function locate(ref: Reference, mark?: number) {
    const node = doc.get().nodes.find((n) => n.id === ref.node_id && n.asset_id === ref.asset_id)
    if (!node) {
      notify('这张图已移除或替换。', true)
      return
    }
    doc.select([node.id])
    doc.focus([node])
    setHighlight({ ...ref, markers: ref.markers.filter((m) => !mark || m.index === mark) })
  }
  const g = useGestures(
    doc,
    stage,
    snapping,
    () => {
      setEditor(false)
      setPanel('')
      setFull(false)
      if (marking) setMarking(false)
      else if (assistant) showAgent(false)
    },
    assistant
      ? (node, point, modifier) => {
          setHighlight(undefined)
          agentInput.current?.insert(node, marking || modifier ? point : undefined)
          setMarking(false)
        }
      : undefined,
  )
  const single = g.picked.length === 1 ? g.picked[0] : undefined
  const index = useMemo(() => new Map(assets.map((a) => [a.id, a])), [assets])
  const asset = single && index.get(single.asset_id)
  const task = asset && tasks.find((t) => t.id === asset.source_task_id)
  const byId = new Map(g.rendered.map((n) => [n.id, n]))
  const initialized = useRef<BoardDocument>()
  const draft = useSession((s) => s.drafts[pid])
  const active = tasks.filter(current)
  const ready = phase !== 'loading' && phase !== 'loadError'
  const pending = slots.filter((s) => active.some((t) => t.id === s.task))
  const frameOnClose = useRef<Task>()
  const radar = radarPreference ?? (nodes.length > 2 && !editor && !pending.length && size.width > 900)
  const requested = useSession((s) => s.mobileEditor)
  useEffect(() => {
    if (requested) {
      showAgent(false)
      setEditor(true)
      setSession({ mobileEditor: false })
    }
  }, [requested])
  useLayoutEffect(() => {
    const el = stage.current!
    const ob = new ResizeObserver(() => {
      if (el.clientWidth > 0 && el.clientHeight > 0)
        setSize({ width: el.clientWidth, height: el.clientHeight })
    })
    ob.observe(el)
    return () => ob.disconnect()
  }, [])
  useEffect(() => {
    doc.onSaved = () => refresh('projects')
    if (initialized.current !== doc) {
      initialized.current = doc
      void doc.load().then(() => {
        const el = stage.current
        if (el?.isConnected) doc.present({ width: el.clientWidth, height: el.clientHeight })
      })
    }
    return () => doc.checkpoint()
  }, [doc])
  useLayoutEffect(() => {
    const el = stage.current
    if (!ready || !el || (!editor && !panel && !assistant) || !single || window.innerWidth <= 840) return
    return doc.reveal(single.id, { width: el.clientWidth, height: el.clientHeight }, panel ? 332 : 0)
  }, [doc, ready, editor, panel, assistant, single?.id, size.width, size.height])
  useLayoutEffect(() => {
    const el = stage.current
    if (!editor && el && frameOnClose.current) {
      const job = frameOnClose.current
      frameOnClose.current = undefined
      doc.frameTask(
        job,
        { width: el.clientWidth, height: el.clientHeight },
        panel && window.innerWidth > 840 ? 332 : 0,
      )
    }
  }, [editor, doc, panel])
  const taskMarker = tasks.map((t) => t.id + t.status).join(',')
  useEffect(() => {
    if (!ready || !tasksQuery.data) return
    const before = doc.get().slots
    const failed = tasksQuery.data.find((t) => t.status === 'failed' && before.some((s) => s.task === t.id))
    doc.reconcile(tasksQuery.data, titleForTask)
    if (failed?.candidate_count)
      notify(problem(failed), false, {
        label: '选片',
        choiceFor: failed.id,
        run: () => open({ kind: 'pick-result', task: failed }),
      })
    else if (failed) notify(problem(failed), true)
  }, [doc, taskMarker, ready, tasksQuery.data])
  const mismatch = !!editor && single?.id !== draft?.source
  const priorNode = nodes.find((n) => n.id === draft?.source)
  const prompt = raw(draft?.values.prompt).trim()
  const needsChoice = mismatch && !!single && !!(prompt || draft?.values[MASK] || draft?.name)
  const cached = editor && mismatch ? recentDraft(snapshot(), pid, single?.id) : undefined
  function chooseSource(carry = false) {
    if (single && !asset) return
    let next = cached
    if (!next || carry) {
      const mode = raw(draft?.values.mode)
      const target = !single ? FREE : carry && draft?.template !== REFINE ? FREE : draft?.template || FREE
      next = blank(target)
      if (target === REFINE)
        next.values.mode = carry || mode === 'inpaint' || mode === 'global' ? 'edit' : mode || 'edit'
      if (carry) next.values.prompt = prompt
    }
    if (single && asset) {
      const tpl = templates.data?.find((t) => t.id === next!.template)
      if (next.template !== FREE && !tpl) return
      next = withAnchor(next, asset, single.id, tpl)
    }
    setDraft(pid, next, false, carry)
  }
  useLayoutEffect(() => {
    if (mismatch && !needsChoice) chooseSource()
  }, [mismatch, needsChoice, single?.id, asset?.id, draft, templates.data])
  function compose() {
    showAgent(false)
    setEditor(true)
    if (window.innerWidth < 1080) setPanel('')
  }
  function onSubmit(next: Task, draft: Draft) {
    doc.reserve(next, draft.label || titleForTask(next))
    if (!current(next)) doc.reconcile([next], titleForTask)
    const stillHere = snapshot().page === 'canvas' && snapshot().project === pid
    if (stillHere && snapshot().drafts[pid] === draft && doc.get().selected[0] === draft.source) {
      frameOnClose.current = next
      setEditor(false)
    }
    notify(
      (next.execution_mode === 'mock' ? '正在生成模拟预览' : '任务已提交') + ' · ' + project.name,
      false,
      {
        label: '定位',
        run: () => {
          if (!stillHere || snapshot().project !== pid || snapshot().page !== 'canvas')
            go('canvas', { project: pid })
          const s = doc.get(),
            pending = s.slots.filter((p) => p.task === next.id),
            finished = s.nodes.filter((n) => n.task_id === next.id)
          if (pending.length) doc.focus(pending)
          else if (finished.length) doc.focus(finished)
          else setPanel('tasks')
        },
      },
    )
  }
  function see(n: CanvasNode) {
    const a = index.get(n.asset_id)
    if (!a) {
      notify('素材尚未同步，请在项目素材中重试。', true)
      return
    }
    open({ kind: 'compare', asset: a, originId: n.origin_asset_id, sourceNode: n })
  }
  function handleDrop(e: React.DragEvent<HTMLDivElement>) {
    const id = e.dataTransfer.getData(ASSET_DRAG_TYPE)
    if (id && index.has(id)) {
      e.preventDefault()
      const r = e.currentTarget.getBoundingClientRect()
      doc.insert([index.get(id)!], {
        x: (e.clientX - r.left - v.x) / v.zoom,
        y: (e.clientY - r.top - v.y) / v.zoom,
      })
      g.clearDrag()
    } else g.events.onDrop(e)
  }
  const upload = () => file.current?.click()
  return (
    <main className={'board' + (full ? ' full-view' : '')}>
      <header className="board-bar">
        <IconButton label="返回画布项目" onClick={() => go('projects')}>
          <ArrowLeft />
        </IconButton>
        <ProjectSwitcher project={project} />
        <ProjectMenu project={project} />
        <span className="v-divider" />
        <SaveControl doc={doc} />
        <span className="fill" />
        {active.length > 0 && (
          <button className="text-action" onClick={() => setPanel('tasks')}>
            <LoaderCircle className="spin" size={15} />
            {active.length} 项生成中
          </button>
        )}
        <IconButton label={full ? '退出专注模式' : '专注模式'} onClick={() => setFull(!full)}>
          {full ? <Minimize2 /> : <Maximize2 />}
        </IconButton>
        <button className="btn small" onClick={upload} disabled={!ready}>
          <Plus />
          导入图片
        </button>
        <button
          className="btn small ag-toggle"
          aria-label="设计助手"
          aria-pressed={assistant}
          disabled={!ready}
          onClick={() => showAgent(!assistant)}
        >
          <MessagesSquare />
          <span>设计助手</span>
        </button>
      </header>
      {assetsQuery.error && <Failure error={assetsQuery.error} retry={assetsQuery.refetch} />}
      {tasksQuery.error && <Failure error={tasksQuery.error} retry={tasksQuery.refetch} />}
      <input
        type="file"
        hidden
        ref={file}
        accept="image/*"
        multiple
        onChange={(e) => {
          if (e.target.files) void g.upload(imageFiles(e.target.files))
          e.target.value = ''
        }}
      />
      <div className="board-work">
        <div
          className={
            'stage' +
            (g.hand ? ' hand' : '') +
            (g.moving ? ' in-motion' : '') +
            (assistant && marking ? ' ag-marking' : '')
          }
          ref={stage}
          tabIndex={-1}
          aria-label="无限画布"
          {...g.events}
          onDrop={handleDrop}
          onDoubleClick={(e) => {
            if (!g.hand && single && !(e.target as Element).closest('.board-overlay')) see(single)
          }}
        >
          <div
            className="board-grid"
            style={{
              backgroundSize:
                (v.zoom > 0.48 ? 24 * v.zoom : 24 * Math.max(1, Math.round(1 / v.zoom)) * v.zoom) +
                'px ' +
                (v.zoom > 0.48 ? 24 * v.zoom : 24 * Math.max(1, Math.round(1 / v.zoom)) * v.zoom) +
                'px',
              backgroundPosition: v.x + 'px ' + v.y + 'px',
            }}
          />
          {phase === 'loading' ? (
            <Pending label="正在读取画布…" />
          ) : phase === 'loadError' ? (
            <div className="board-overlay stage-empty">
              <Failure error={new Error(error)} retry={() => doc.retry()} />
            </div>
          ) : (
            <>
              <div
                className="world"
                style={{ transform: 'translate(' + v.x + 'px,' + v.y + 'px) scale(' + v.zoom + ')' }}
              >
                <svg className="linework" aria-hidden="true">
                  {edges.map((link) => {
                    const a = byId.get(link.source),
                      b = byId.get(link.target)
                    if (!a || !b) return null
                    return (
                      <g key={link.id}>
                        <path d={curve(a, b)} vectorEffect="non-scaling-stroke">
                          <title>{link.label}</title>
                        </path>
                        {v.zoom > 0.56 &&
                          Math.abs(center(b).x - center(a).x) - (a.width + b.width) / 2 > 90 / v.zoom && (
                            <text
                              x={(center(b).x + center(a).x) / 2}
                              y={(center(b).y + center(a).y) / 2 - 7 / v.zoom}
                              textAnchor="middle"
                              fontSize={10 / v.zoom}
                            >
                              {link.label}
                            </text>
                          )}
                      </g>
                    )
                  })}
                  {pending.map((s) => {
                    const a = s.source && byId.get(s.source)
                    return a ? (
                      <path
                        key={s.task + s.index}
                        d={curve(a, s)}
                        strokeDasharray="5 4"
                        vectorEffect="non-scaling-stroke"
                      />
                    ) : null
                  })}
                </svg>
                {g.rendered.map((n) => {
                  const picked = selected.includes(n.id),
                    a = index.get(n.asset_id)
                  const status = statuses.data?.[n.asset_id]
                  return (
                    <div
                      data-node={n.id}
                      key={n.id}
                      className={'artboard alpha' + (picked ? ' picked' : '')}
                      style={
                        {
                          left: n.x,
                          top: n.y,
                          width: n.width,
                          height: n.height,
                          '--inv': 1 / v.zoom,
                        } as React.CSSProperties
                      }
                    >
                      <Picture url={a?.url || n.url} alt={n.title} />
                      {assistant &&
                        (highlight ? [highlight] : references)
                          .find((ref) => ref.node_id === n.id && ref.asset_id === n.asset_id)
                          ?.markers.map((m) => (
                            <span
                              key={m.index}
                              className="ag-pin"
                              style={{ left: m.x * 100 + '%', top: m.y * 100 + '%' }}
                            >
                              {m.index}
                            </span>
                          ))}
                      {(v.zoom > 0.3 || picked) && (
                        <div className="node-meta" style={{ width: n.width * v.zoom }}>
                          {a?.is_adopted && <Check size={12} />}
                          <span className="ellipsis">{n.title}</span>
                          {status?.status === 'pending' && <span>待审</span>}
                          {status?.status === 'approved' && <span>已入库</span>}
                        </div>
                      )}
                      {picked &&
                        ['nw', 'ne', 'sw', 'se'].map((c) => (
                          <span key={c} data-corner={c} className={'handle ' + c} />
                        ))}
                    </div>
                  )
                })}
                {g.guides.map((guide) => (
                  <div
                    className={'guide ' + guide.axis + (guide.gap ? ' gap' : '')}
                    key={guide.axis}
                    style={
                      guide.axis === 'x'
                        ? {
                            left: guide.line,
                            top: guide.start,
                            width: 1 / v.zoom,
                            height: guide.end - guide.start,
                          }
                        : {
                            top: guide.line,
                            left: guide.start,
                            height: 1 / v.zoom,
                            width: guide.end - guide.start,
                          }
                    }
                  />
                ))}
                {g.marquee && (
                  <div
                    className="marquee"
                    style={{
                      left: g.marquee.x,
                      top: g.marquee.y,
                      width: g.marquee.width,
                      height: g.marquee.height,
                      borderWidth: 1 / v.zoom,
                    }}
                  />
                )}
              </div>
              {pending.map((slot) => (
                <div
                  className="pending-frame"
                  key={slot.task + slot.index}
                  style={{
                    left: slot.x * v.zoom + v.x,
                    top: slot.y * v.zoom + v.y,
                    width: slot.width * v.zoom,
                    height: slot.height * v.zoom,
                  }}
                >
                  <Progress task={active.find((t) => t.id === slot.task)!} index={slot.index} />
                </div>
              ))}
              {!nodes.length && !pending.length && !g.moving && (
                <div className="board-overlay stage-empty">
                  <div className="empty-drawing">
                    <Images size={32} />
                  </div>
                  <h2>拖入图片，开始推敲方案</h2>
                  <p>也可以按 ⌘ V 粘贴截图，或从这里直接生成。</p>
                  <div className="row">
                    <button className="btn" onClick={upload}>
                      <ImagePlus />
                      选择图片
                    </button>
                    <button className="btn dark" onClick={compose}>
                      开始创作
                      <ChevronRight size={15} />
                    </button>
                  </div>
                </div>
              )}
              <div className="board-overlay board-panels">
                {panels.map(({ key, label, icon: Icon }) => (
                  <IconButton
                    key={key}
                    label={label}
                    onClick={() => setPanel((p) => (p === key ? '' : key))}
                    aria-pressed={panel === key}
                  >
                    <Icon />
                  </IconButton>
                ))}
                <IconButton label="导航雷达" aria-pressed={radar} onClick={() => setRadar(!radar)}>
                  <MapIcon />
                </IconButton>
              </div>
              {panel && (
                <Inspector
                  doc={doc}
                  mode={panel}
                  assets={assets}
                  tasks={tasks}
                  close={() => setPanel('')}
                  compose={compose}
                />
              )}
              {!!nodes.length && radar && <Radar doc={doc} size={size} />}
              <Zoom doc={doc} />
              <Dock
                doc={doc}
                tool={g.tool}
                setTool={g.setTool}
                snapping={snapping}
                setSnapping={setSnap}
                upload={upload}
                compose={compose}
              />
              {g.picked.length > 0 && !g.moving && !g.hand && (
                <SelectionTools
                  key={single?.id || 'multiple'}
                  doc={doc}
                  project={project}
                  nodes={g.picked}
                  asset={asset}
                  task={task}
                  compose={compose}
                  size={size}
                  inset={panel ? 332 : 0}
                />
              )}
              {g.busy && (
                <div className="board-busy">
                  <LoaderCircle className="spin" />
                  正在导入图片…
                </div>
              )}
              {g.over && <div className="drag-cover">松开将图片放在此处</div>}
            </>
          )}
        </div>
        {usedAgent && (
          <AgentPanel
            project={project}
            doc={doc}
            active={assistant}
            selected={g.picked}
            editorRef={agentInput}
            marking={marking}
            toggleMark={() => {
              g.setTool('select')
              setMarking((v) => !v)
            }}
            close={() => showAgent(false)}
            onReferences={setReferences}
            locate={locate}
          />
        )}
        {editor && needsChoice && asset && single ? (
          <section className="composer board-composer switch-draft" aria-label="选择画布底图">
            <div className="composer-head">
              <strong>切换编辑对象</strong>
              <span className="fill" />
              <IconButton label="收起创作面板" onClick={() => setEditor(false)}>
                <X />
              </IconButton>
            </div>
            <div className="compose-fields">
              <Picture url={asset.url} alt="新选中的底图" />
              <strong>
                {single.title} · {dimensions(asset)}
              </strong>
              <p>
                {cached
                  ? '这张图有独立的「' + workflowName(cached.template, templates.data) + '」草稿。'
                  : '选中了另一张图，上一稿已保留。'}
              </p>
              <button className="btn dark" onClick={() => chooseSource(false)}>
                {cached ? '继续编辑这张图' : '改这张'}
              </button>
              {prompt && (
                <div className="carry-prompt">
                  <p>{prompt}</p>
                  <button className="btn" onClick={() => chooseSource(true)}>
                    沿用指令
                  </button>
                  <small>仅带入文字，不带入遮罩、参考图或模型。</small>
                </div>
              )}
              {priorNode && (
                <button
                  className="text-action"
                  onClick={() => {
                    doc.select([priorNode.id])
                    doc.focus([priorNode])
                  }}
                >
                  回到上一张图
                </button>
              )}
            </div>
          </section>
        ) : editor && (!single || asset) && !mismatch ? (
          <Composer
            detach={() => doc.select([])}
            pid={pid}
            anchor={single && asset ? { nodeId: single.id, asset, title: single.title } : undefined}
            hide={() => setEditor(false)}
            onSubmit={onSubmit}
          />
        ) : null}
      </div>
    </main>
  )
}
export default function Canvas() {
  const id = useSession((s) => s.project)
  const projects = useProjects()
  const project = projects.data?.find((p) => p.id === id)
  if (projects.isPending) return <Pending />
  if (projects.error) return <Failure error={projects.error} retry={projects.refetch} />
  if (!project)
    return (
      <Empty title="未找到画布项目">
        <button className="btn" onClick={() => go('projects')}>
          返回项目列表
        </button>
      </Empty>
    )
  return <Board key={id} doc={documentFor(id)} project={project} />
}
