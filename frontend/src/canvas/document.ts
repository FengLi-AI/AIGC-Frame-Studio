import { copyOrigin, type Origin } from './origin.ts'
import { createStore } from 'zustand/vanilla'
import { api, ApiError } from '../api.ts'
import type { Asset, CanvasViewport, CanvasNode, CanvasData, Task } from '../types.ts'
import { current, errorMessage, ratioOf, read, write } from '../core/util.ts'
import {
  edge,
  bounds,
  fit,
  nodeFrom,
  planSlots,
  sizeFor,
  vacant,
  world,
  dimension,
  type Scene,
  type Slot,
  type Size,
  type Point,
} from './geometry.ts'

type Snapshot = Scene & { viewport: CanvasViewport }
type Journal = { base: number; snapshot: Snapshot }
type Phase = 'loading' | 'loadError' | 'saved' | 'changed' | 'saving' | 'conflict' | 'error'
type Board = Snapshot & {
  slots: Slot[]
  selected: string[]
  revision: number
  confirmedAt: number | null
  phase: Phase
  error: string
  past: Scene[]
  future: Scene[]
}
type Transport = Pick<typeof api, 'canvas' | 'saveCanvas'>
const initial: Board = {
  nodes: [],
  edges: [],
  viewport: { x: 0, y: 0, zoom: 1 },
  slots: [],
  selected: [],
  revision: 0,
  confirmedAt: null,
  phase: 'loading',
  error: '',
  past: [],
  future: [],
}
const scene = ({ nodes, edges }: Scene): Scene => ({ nodes, edges })
const snapshot = (s: Snapshot): Snapshot => ({ ...scene(s), viewport: s.viewport })
const cleanSelection = (scene: Scene, ids: string[]) =>
  ids.filter((id) => scene.nodes.some((n) => n.id === id))
const key = (pid: string) => 'astra.canvas.' + pid
const screenKey = (pid: string) => 'astra.canvas.screen.' + pid
const jobs = (pid: string) => 'astra.canvas.jobs.' + pid
const historyLimit = 75

/** One queue and revision counter per project. Navigation never retargets a save. */
export class BoardDocument {
  readonly pid: string
  private transport: Transport
  store = createStore<Board>(() => initial)
  get = this.store.getState
  private set = this.store.setState
  private timer: ReturnType<typeof setTimeout> | undefined
  private saving?: Promise<void>
  private changes = 0
  private written = 0
  private hasContent = false
  private loading?: Promise<void>
  private generation = 0
  private completed = new Set<string>()
  private savedScene?: Snapshot
  // Keep the remote revision on which a recovered draft was actually based.
  // Merely viewing a newer remote revision cannot resolve a conflict.
  private conflictBase?: number
  private opening?: string[]
  size: Size = { width: 1000, height: 680 }
  onSaved?: () => void
  constructor(pid: string, transport: Transport = api) {
    this.pid = pid
    this.transport = transport
  }
  get dirty() {
    return this.changes !== this.written
  }
  private get ready() {
    return !['loading', 'loadError'].includes(this.get().phase)
  }
  async load(discard = false) {
    if (this.loading) return this.loading
    if (this.saving) await this.saving
    if (this.dirty && !discard) return
    const previous = this.get()
    this.set({ phase: 'loading', error: '' })
    const token = ++this.generation
    const response = this.transport
      .canvas(this.pid)
      .then((data) => {
        if (token !== this.generation) return
        if (!data.viewport || !Number.isFinite(data.viewport.zoom) || data.viewport.zoom <= 0)
          data.viewport = initial.viewport
        this.savedScene = snapshot(data)
        const backup = discard ? null : read<Journal | null>(key(this.pid), null)
        this.hasContent = data.nodes.length > 0 || data.edges.length > 0
        const resume = !discard && previous.phase === 'saved' && previous.revision === data.revision
        if (!resume) this.completed.clear()
        this.changes = this.written = 0
        const pending = read<Slot[]>(jobs(this.pid), []).filter(
          (s) => !data.nodes.some((n) => n.task_id === s.task),
        )
        const restore = backup && JSON.stringify(backup.snapshot) !== JSON.stringify(snapshot(data))
        const conflict = restore && backup.base !== data.revision
        this.conflictBase = conflict ? backup.base : undefined
        const history =
          resume && !restore
            ? {
                past: previous.past,
                future: previous.future,
                selected: cleanSelection(data, previous.selected),
              }
            : {}
        this.set({
          ...initial,
          ...history,
          ...(restore ? backup.snapshot : snapshot(data)),
          slots: pending,
          revision: data.revision,
          confirmedAt: resume ? previous.confirmedAt : null,
          phase: conflict ? 'conflict' : 'saved',
          error: conflict ? '本机草稿和服务端版本不同，已暂停保存。' : '',
        })
        if (restore) this.changed()
        else write(key(this.pid), null)
      })
      .catch((error) => {
        this.set({ phase: 'loadError', error: errorMessage(error) })
      })
      .finally(() => {
        this.loading = undefined
      })
    this.loading = response
    return response
  }
  private journal() {
    const s = this.get()
    write(key(this.pid), this.dirty ? { base: this.conflictBase ?? s.revision, snapshot: snapshot(s) } : null)
  }
  private changed() {
    this.changes++
    const phase = this.get().phase
    clearTimeout(this.timer)
    if (phase === 'conflict' || phase === 'error') {
      this.journal()
      return
    }
    if (phase !== 'saving') this.set({ phase: 'changed' })
    this.timer = setTimeout(() => void this.flush(), 360)
  }
  async flush() {
    clearTimeout(this.timer)
    if (this.saving) return this.saving
    if (!this.ready || !this.dirty || ['conflict', 'error'].includes(this.get().phase)) return
    this.saving = this.send().finally(() => {
      this.saving = undefined
    })
    return this.saving
  }
  private async send() {
    while (this.dirty) {
      const revisionToken = this.changes
      const data = this.get(),
        size = this.size
      this.set({ phase: 'saving', error: '' })
      this.journal()
      try {
        const result = await this.transport.saveCanvas(this.pid, {
          ...snapshot(data),
          expected_revision: data.revision,
        })
        this.written = revisionToken
        write(screenKey(this.pid), { ...size, revision: result.revision })
        this.hasContent = !!(result.nodes.length || result.edges.length)
        this.savedScene = snapshot(result)
        this.set({
          revision: result.revision,
          confirmedAt: Date.now(),
          phase: this.dirty ? 'saving' : 'saved',
        })
        this.journal()
        const pending = read<Slot[]>(jobs(this.pid), [])
        if (pending.length)
          write(
            jobs(this.pid),
            pending.filter(
              (s) => !this.completed.has(s.task) || !result.nodes.some((n) => n.task_id === s.task),
            ),
          )
      } catch (error) {
        this.set({
          phase: error instanceof ApiError && error.status === 409 ? 'conflict' : 'error',
          error: errorMessage(error),
        })
        this.journal()
        return
      }
    }
    this.onSaved?.()
  }
  async retry() {
    if (this.get().phase === 'loadError') return this.load()
    if (this.get().phase === 'error') {
      this.set({ phase: 'changed', error: '' })
      await this.flush()
    }
  }
  focusOnOpen(ids: string[]) {
    this.opening = ids
  }
  checkpoint() {
    if (this.dirty) {
      this.journal()
      void this.flush()
    }
  }
  select(ids: string[]) {
    this.set({ selected: ids })
  }
  view(viewport: CanvasViewport) {
    if (!this.ready) return
    this.set({ viewport })
    this.changed()
  }
  // A saved desktop translation can place all artwork outside a phone screen.
  // Adapting the initial view is local only. Browsing must not increment revisions.
  present(size: Size) {
    if (size.width <= 0 || size.height <= 0) return
    this.size = size
    const state = this.get()
    if (state.phase !== 'saved') return
    if (this.opening) {
      const added = state.nodes.filter((n) => this.opening!.includes(n.id))
      this.opening = undefined
      if (added.length) {
        this.set({
          viewport: fit(added, size, Math.min(104, size.width / 7, size.height / 6), 1.3),
          selected: added.map((n) => n.id),
        })
        return
      }
    }
    const all = [...state.nodes, ...state.slots]
    if (!all.length) return
    const last = read<(Size & { revision: number }) | null>(screenKey(this.pid), null)
    const known = last?.revision === state.revision
    if (
      known &&
      Math.abs(last.width - size.width) < 8 &&
      Math.abs(last.height - size.height) < 8 &&
      state.viewport.zoom > 0.025
    )
      return
    const v = state.viewport
    const inside = all.some((n) => {
      const x = n.x * v.zoom + v.x,
        y = n.y * v.zoom + v.y,
        w = n.width * v.zoom,
        h = n.height * v.zoom
      return (
        Math.min(size.width, x + w) - Math.max(0, x) > 0.65 * w &&
        Math.min(size.height, y + h) - Math.max(0, y) > 0.65 * h
      )
    })
    if (
      !inside ||
      (state.viewport.zoom <= 0.025 && bounds(all).width * state.viewport.zoom < 80) ||
      (known && (last.width > size.width * 1.4 || last.height > size.height * 1.6))
    )
      this.set({ viewport: fit(all, size, Math.min(80, size.width / 9, size.height / 6)) })
  }
  // Opening the inspector temporarily narrows the desktop stage. Reveal a clipped
  // image without writing a new revision. Any deliberate camera movement wins.
  reveal(id: string, size: Size, inset = 0) {
    const state = this.get(),
      v = state.viewport
    const item = state.nodes.find((n) => n.id === id)
    if (!item || size.width <= 0 || size.height <= 0) return
    const start = Math.min(inset, size.width * 0.58)
    const space = { ...size, width: size.width - start }
    const pad = Math.min(90, space.width / 6, space.height / 6)
    const left = item.x * v.zoom + v.x,
      top = item.y * v.zoom + v.y
    if (
      left >= pad + start &&
      top >= pad &&
      left + item.width * v.zoom <= size.width - pad &&
      top + item.height * v.zoom <= size.height - pad
    )
      return
    const view = fit([item], space, pad, v.zoom)
    view.x += start
    this.set({ viewport: view })
    return () => {
      if (this.get().viewport === view) this.set({ viewport: v })
    }
  }
  focus(rects: CanvasNode[] | Slot[] | undefined = undefined) {
    const state = this.get()
    this.view(
      fit(
        rects ?? [...state.nodes, ...state.slots],
        this.size,
        Math.min(80, this.size.width / 6, this.size.height / 6),
      ),
    )
  }
  panTo(p: Point) {
    const { zoom } = this.get().viewport
    this.view({ zoom, x: this.size.width / 2 - p.x * zoom, y: this.size.height / 2 - p.y * zoom })
  }
  private allowed(next: Scene) {
    if (!next.nodes.length && (this.hasContent || this.get().phase === 'saving')) return false
    return this.ready
  }
  change(next: Scene, selection?: string[]) {
    if (!this.allowed(next)) return false
    const s = this.get()
    this.set({
      ...next,
      selected: cleanSelection(next, selection ?? s.selected),
      past: [...s.past.slice(-historyLimit + 1), scene(s)],
      future: [],
    })
    this.changed()
    return true
  }
  updateNodes(nodes: CanvasNode[], selection?: string[]) {
    return this.change({ nodes, edges: this.get().edges }, selection)
  }
  remove(ids: string[]) {
    const { nodes, edges } = this.get()
    return this.change({
      nodes: nodes.filter((n) => !ids.includes(n.id)),
      edges: edges.filter((e) => !ids.includes(e.source) && !ids.includes(e.target)),
    })
  }
  undo(redo = false) {
    const s = this.get()
    const from = redo ? s.future : s.past,
      next = from[from.length - 1]
    if (!next || !this.allowed(next)) return false
    this.set({
      ...next,
      past: redo ? [...s.past, scene(s)] : s.past.slice(0, -1),
      future: redo ? s.future.slice(0, -1) : [...s.future, scene(s)],
      selected: cleanSelection(next, s.selected),
    })
    this.changed()
    return true
  }
  private insertPoint(size: Size) {
    const c = world({ x: this.size.width / 2, y: this.size.height / 2 }, this.get().viewport)
    return { x: c.x - size.width / 2, y: c.y - size.height / 2 }
  }
  insert(assets: Asset[], at?: Point, origin?: string, title?: string, source?: Origin) {
    if (!this.ready || assets.some((a) => a.project_id !== this.pid))
      throw new Error('素材与画布项目不一致，已取消添加。')
    const { nodes, edges, slots } = this.get()
    const added: CanvasNode[] = [],
      lines = [...edges]
    for (const a of assets) {
      const size = sizeFor(a),
        parent = nodes.find((n) => n.asset_id === a.parent_asset_id)
      const start = at ?? (parent ? { x: parent.x + parent.width + 62, y: parent.y } : this.insertPoint(size))
      const place = vacant(size, [...nodes, ...slots, ...added], start, parent ? 'down' : 'right')
      const node = nodeFrom(a, place, title)
      Object.assign(
        node,
        copyOrigin(
          source ?? nodes.find((n) => n.asset_id === a.id && (n.origin_asset_id || n.origin_vault_id)),
        ),
      )
      if (origin) node.origin_asset_id = origin
      if (parent) lines.push(edge(parent.id, node.id, '关联'))
      added.push(node)
    }
    if (added.length) {
      this.change(
        { nodes: [...nodes, ...added], edges: lines },
        added.map((n) => n.id),
      )
      if (!at)
        this.view(
          fit(
            added,
            this.size,
            Math.min(92, this.size.width / 7, this.size.height / 6),
            this.get().viewport.zoom,
          ),
        )
    }
    return added
  }
  reserve(task: Task, label: string) {
    if (task.project_id !== this.pid || !this.ready) return
    const { nodes, slots } = this.get()
    if (
      slots.some((s) => s.task === task.id) ||
      nodes.some((n) => n.task_id === task.id) ||
      this.completed.has(task.id)
    )
      return
    const anchor =
      nodes.find((n) => n.id === task.source_node_id) ??
      nodes.find((n) => n.asset_id === task.parent_asset_id)
    const input = task.inputs
    const ratio = ratioOf(input.aspect_ratio, anchor ? anchor.width / anchor.height : 1)
    const size = dimension(
      ratio,
      anchor ? Math.max(180, Math.min(640, Math.max(anchor.width, anchor.height))) : 360,
    )
    const positions = planSlots(
      Number(input.batch_size) || 1,
      size,
      [...nodes, ...slots],
      anchor,
      this.insertPoint(size),
    )
    const next = positions.map((position, index) => ({
      ...position,
      index,
      label,
      task: task.id,
      source: anchor?.id,
    }))
    this.set({ slots: [...slots, ...next] })
    write(jobs(this.pid), [...read<Slot[]>(jobs(this.pid), []).filter((s) => s.task !== task.id), ...next])
  }
  // Only frame a job once, when the submitting editor returns to the full stage.
  // Polls, restores and background completions must leave the camera alone.
  frameTask(task: Task, size: Size, inset = 0) {
    if (task.project_id !== this.pid || size.width <= 0 || size.height <= 0) return
    const { nodes, slots, viewport: v } = this.get()
    const anchor =
      nodes.find((n) => n.id === task.source_node_id) ??
      nodes.find((n) => n.asset_id === task.parent_asset_id)
    const results = [
      ...slots.filter((s) => s.task === task.id),
      ...nodes.filter((n) => n.task_id === task.id),
    ]
    if (!results.length) return
    const rects = anchor ? [anchor, ...results] : results
    const start = Math.min(inset, size.width * 0.58)
    const space = { ...size, width: size.width - start }
    const pad = Math.min(92, space.width * 0.15, space.height * 0.15)
    const r = bounds(rects)
    if (
      r.x * v.zoom + v.x >= start + pad &&
      r.y * v.zoom + v.y >= pad &&
      (r.x + r.width) * v.zoom + v.x <= size.width - pad &&
      (r.y + r.height) * v.zoom + v.y <= size.height - pad
    )
      return
    const view = fit(rects, space, pad, v.zoom)
    view.x += start
    this.view(view)
  }
  reconcile(tasks: Task[], title: (t: Task) => string) {
    if (!this.ready) return
    for (const t of tasks) if (current(t)) this.reserve(t, title(t))
    const completed = tasks.filter(
      (t) => t.project_id === this.pid && !current(t) && this.get().slots.some((s) => s.task === t.id),
    )
    for (const task of completed) {
      const state = this.get()
      const positions = state.slots.filter((s) => s.task === task.id)
      const other = state.slots.filter((s) => s.task !== task.id)
      this.completed.add(task.id)
      this.set({ slots: other })
      if (task.status !== 'succeeded' || !task.output_assets.length) {
        write(
          jobs(this.pid),
          read<Slot[]>(jobs(this.pid), []).filter((s) => s.task !== task.id),
        )
        continue
      }
      const nodes = [...state.nodes],
        edges = [...state.edges]
      task.output_assets.forEach((asset, i) => {
        if (nodes.some((n) => n.asset_id === asset.id)) return
        const slot = positions[i] ?? positions[0]
        const size = dimension(asset.width / asset.height, Math.max(slot.width, slot.height))
        const position = vacant(size, [...nodes, ...other], slot)
        const node = nodeFrom(
          asset,
          position,
          slot.label + (task.output_assets.length > 1 ? ' ' + (i + 1) : ''),
        )
        node.template_id = task.template_id
        nodes.push(node)
        if (slot.source && state.nodes.some((n) => n.id === slot.source))
          edges.push(edge(slot.source, node.id, slot.label))
      })
      this.change({ nodes, edges })
    }
  }
  export() {
    return JSON.stringify(
      { project_id: this.pid, revision: this.get().revision, ...snapshot(this.get()) },
      null,
      2,
    )
  }
  /** Explicit conflict resolution preserves remote edits and inserts changed local
   * nodes as new, non-overlapping copies. No forced revision overwrite. */
  async preserveBoth() {
    const remote: CanvasData = await this.transport.canvas(this.pid)
    const local = this.get()
    const changes = local.nodes.filter((n) => {
      const was = this.savedScene?.nodes.find((p) => p.id === n.id)
      return !was || JSON.stringify(n) !== JSON.stringify(was) || !remote.nodes.some((r) => r.id === n.id)
    })
    const nodes = [...remote.nodes],
      edges = [...remote.edges]
    const mapped = new Map<string, string>()
    for (const n of changes) {
      const existing = nodes.find((r) => r.id === n.id)
      if (JSON.stringify(n) === JSON.stringify(existing)) continue
      const id = existing ? n.id + '_' + Date.now().toString(36) : n.id
      mapped.set(n.id, id)
      const place = vacant({ width: n.width, height: n.height }, nodes, n, 'right')
      nodes.push({ ...n, ...place, id, title: n.title + (existing ? ' · 本机副本' : '') })
    }
    for (const e of local.edges) {
      if (!mapped.has(e.source) && !mapped.has(e.target)) continue
      const source = mapped.get(e.source) ?? e.source,
        target = mapped.get(e.target) ?? e.target
      if (nodes.some((n) => n.id === source) && nodes.some((n) => n.id === target))
        edges.push(edge(source, target, e.label || '关联'))
    }
    this.conflictBase = undefined
    this.savedScene = snapshot(remote)
    this.set({
      nodes,
      edges,
      revision: remote.revision,
      past: [],
      future: [],
      selected: Array.from(mapped.values()),
      phase: 'changed',
      error: '',
    })
    this.focus()
    await this.flush()
  }
}
const documents = new Map<string, BoardDocument>()
export function documentFor(id: string) {
  let doc = documents.get(id)
  if (!doc) {
    doc = new BoardDocument(id)
    documents.set(id, doc)
  }
  return doc
}
export function forget(id: string) {
  documents.delete(id)
  write(key(id), null)
  write(jobs(id), null)
  write(screenKey(id), null)
}
if (typeof window !== 'undefined') {
  window.addEventListener('beforeunload', (event) => {
    for (const doc of documents.values())
      if (doc.dirty) {
        doc.checkpoint()
        event.preventDefault()
        event.returnValue = true
      }
  })
  window.addEventListener('pagehide', () => {
    for (const doc of documents.values()) doc.checkpoint()
  })
}
