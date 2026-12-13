import test from 'node:test'
import assert from 'node:assert/strict'
import { BoardDocument } from '../src/canvas/document.ts'
import { ApiError } from '../src/api.ts'
import {
  bounds,
  world,
  zoomAt,
  fit,
  intersects,
  planSlots,
  resized,
  snap,
  center,
  tidy,
} from '../src/canvas/geometry.ts'

const records = new Map()
globalThis.localStorage = { setItem: (k, v) => records.set(k, v), getItem: (k) => records.get(k) ?? null }
const identity = { x: 0, y: 0, zoom: 1 }
const frame = (x = 0, y = 0, width = 160, height = 90) => ({ x, y, width, height })
const node = (id, x = 0) => ({
  ...frame(x),
  asset_id: id,
  id,
  title: '素材 ' + id,
  kind: 'upload',
  url: '/api/v1/assets/' + id + '/file',
})
const fixture = (pid, nodes = [node('source')]) => {
  let current = { project_id: pid, nodes, edges: [], viewport: identity, revision: 1 }
  const calls = []
  const server = {
    canvas: async (id) => {
      assert.equal(id, pid)
      return structuredClone(current)
    },
    saveCanvas: async (id, { expected_revision, ...data }) => {
      calls.push([id, expected_revision])
      assert.equal(id, pid)
      if (current.revision !== expected_revision)
        throw new ApiError('revision', 'CANVAS_REVISION_CONFLICT', 409)
      assert.ok(!current.nodes.length || data.nodes.length)
      current = { project_id: id, revision: expected_revision + 1, ...structuredClone(data) }
      return current
    },
  }
  return { pid, calls, server, board: () => new BoardDocument(pid, server), read: () => current }
}
const near = (x, y) => assert.ok(Math.abs(x - y) < 1e-7)

test('cursor-relative zoom, proportional sizing and centering survive wide aspect ratios', () => {
  const p = { x: 132.25, y: 554.8 },
    v = { x: -167.7, y: 642.08, zoom: 0.47 }
  for (const zoom of [0.005, 0.5, 1.6, 54]) {
    const q = zoomAt(v, p, zoom)
    near(world(p, v).x, world(p, q).x)
    near(world(p, v).y, world(p, q).y)
    assert.ok(q.zoom >= 0.025 && q.zoom <= 12)
  }
  const box = frame(-48, 13, 520, 101)
  for (const corner of ['nw', 'ne', 'sw', 'se']) {
    const r = resized(box, corner, p, 0.47)
    near(r.width / r.height, box.width / box.height)
    near(corner.endsWith('w') ? r.x + r.width : r.x, corner.endsWith('w') ? box.x + box.width : box.x)
    near(corner.startsWith('n') ? r.y + r.height : r.y, corner.startsWith('n') ? box.y + box.height : box.y)
  }
  const all = [box, frame(-1700, -582, 300, 300)]
  const view = fit(all, { width: 840, height: 557 }, 48)
  const c = center(bounds(all))
  near(c.x * view.zoom + view.x, 420)
  near(c.y * view.zoom + view.y, 278.5)
})
test('opening a narrow inspector reveals clipped artwork without saving or overriding user navigation', async () => {
  const fx = fixture('inspect', [node('right', 960)])
  const board = fx.board()
  await board.load()
  const v = board.get().viewport
  const close = board.reveal('right', { width: 840, height: 570 })
  const shown = board.get().viewport
  assert.ok(shown.x !== v.x)
  assert.ok(shown.zoom <= v.zoom)
  assert.equal(board.dirty, false)
  close()
  assert.deepEqual(board.get().viewport, v)
  const cancel = board.reveal('right', { width: 840, height: 570 })
  const changed = { x: -110, y: 20, zoom: 1.2 }
  board.view(changed)
  cancel()
  assert.deepEqual(board.get().viewport, changed)
  await board.flush()
  assert.equal(fx.calls.length, 1)
  assert.deepEqual(fx.read().viewport, changed)
})
test('history survives a project switch only while the remote revision still matches', async () => {
  const fx = fixture('return-to-project')
  const board = fx.board()
  await board.load()
  board.updateNodes([node('source', 120)])
  await board.flush()
  await board.load()
  assert.equal(board.undo(), true)
  await board.flush()
  assert.equal(fx.read().nodes[0].x, 0)
  await fx.server.saveCanvas(fx.pid, {
    expected_revision: fx.read().revision,
    nodes: [node('external')],
    edges: [],
    viewport: identity,
  })
  await board.load()
  assert.equal(board.undo(true), false)
  assert.equal(board.get().nodes[0].id, 'external')
})
test('snapping uses screen distances, honors axis locks, and places outputs without collisions', () => {
  const obstacle = frame()
  assert.deepEqual(snap(frame(4, 150), [obstacle], 1).adjustment, { x: -4, y: 0 })
  assert.equal(snap(frame(4, 150), [obstacle], 3).adjustment.x, 0)
  assert.equal(snap(frame(4, 150), [obstacle], 1, 'x').adjustment.x, 0)
  assert.equal(snap(frame(198), [obstacle], 1).adjustment.x, -2)
  const nodes = [obstacle, frame(220), frame(220, 125)]
  const planned = planSlots(4, { width: 220, height: 110 }, nodes, obstacle)
  for (const [i, p] of planned.entries())
    assert.ok(![...nodes, ...planned.slice(0, i)].some((n) => intersects(p, n, 35)))
  const untouched = node('a', -1500)
  const layout = tidy([untouched, node('b'), node('c')], ['b', 'c'])
  assert.equal(layout[0], untouched)
  assert.ok(!intersects(layout[1], layout[2]))
})
test('autosaves serialize edits made during an outstanding write and confine them to their own projects', async () => {
  const a = fixture('a'),
    b = fixture('b')
  const doc = a.board(),
    other = b.board()
  await Promise.all([doc.load(), other.load()])
  doc.view({ x: 2, y: 3, zoom: 0.5 })
  const saving = doc.flush()
  doc.view({ x: 20, y: 7, zoom: 1 })
  doc.view({ x: 50, y: 54, zoom: 3 })
  other.view({ x: 6, y: 7, zoom: 2 })
  await Promise.all([saving, other.flush(), doc.flush()])
  assert.deepEqual(a.calls, [
    ['a', 1],
    ['a', 2],
  ])
  assert.deepEqual(b.calls, [['b', 1]])
  assert.equal(a.read().viewport.x, 50)
  assert.equal(b.read().viewport.x, 6)
  assert.equal(doc.dirty, false)
  assert.equal(doc.remove(['source']), false)
  assert.throws(() => doc.insert([{ ...node('other'), project_id: 'b' }]), /不一致/)
})
test('a conflict cannot silently resolve itself on a second reload, preserving both versions is explicit', async () => {
  const f = fixture('conflict')
  const local = f.board(),
    remote = f.board()
  await Promise.all([local.load(), remote.load()])
  remote.updateNodes([node('source', 30), node('remote', 340)])
  await remote.flush()
  local.updateNodes([node('source', 10), node('extra', 750)])
  await local.flush()
  assert.equal(local.get().phase, 'conflict')
  for (let n = 0; n < 3; n++) {
    const restored = f.board()
    await restored.load()
    await restored.flush()
    assert.equal(restored.get().phase, 'conflict')
    assert.equal(f.read().nodes[0].x, 30)
    assert.equal(f.read().revision, 2)
    assert.equal(restored.get().nodes[0].x, 10)
    if (n === 2) await restored.preserveBoth()
  }
  const saved = f.read()
  assert.equal(saved.revision, 3)
  assert.equal(saved.nodes.length, 4)
  assert.equal(saved.nodes.filter((n) => n.asset_id === 'source').length, 2)
  assert.equal(new Set(saved.nodes.map((n) => n.id)).size, 4)
  assert.equal(saved.nodes[0].x, 30)
  const reload = f.board()
  await reload.load()
  assert.equal(reload.get().phase, 'saved')
  assert.deepEqual(reload.get().nodes, saved.nodes)
})
test('a transient failure stops automatic writes until explicitly retried, then persists latest edits', async () => {
  const f = fixture('offline')
  const doc = f.board()
  await doc.load()
  const write = f.server.saveCanvas
  f.server.saveCanvas = async () => {
    throw new Error('disconnected')
  }
  doc.updateNodes([node('source', 4)])
  await doc.flush()
  assert.equal(doc.get().phase, 'error')
  assert.equal(doc.get().confirmedAt, null)
  f.server.saveCanvas = write
  doc.view({ x: 100, y: 200, zoom: 3 })
  await doc.flush()
  assert.equal(f.read().revision, 1)
  await doc.retry()
  assert.equal(doc.get().phase, 'saved')
  assert.ok(doc.get().confirmedAt > 0 && doc.get().confirmedAt <= Date.now())
  assert.equal(f.read().revision, 2)
  assert.equal(f.read().nodes[0].x, 4)
  assert.equal(f.read().viewport.x, 100)
})
test('reserves batch positions per project, restores pending work on return, reconciles once and undoes edges', async () => {
  const f = fixture('slots')
  const doc = f.board()
  await doc.load()
  const task = {
    id: 'task1',
    project_id: f.pid,
    status: 'running',
    source_node_id: 'source',
    inputs: { batch_size: 2, aspect_ratio: '16:9' },
    output_assets: [],
  }
  const render = () => '方案'
  doc.reconcile([task, task, { ...task, id: 'foreign', project_id: 'another' }], render)
  const first = doc.get().slots
  assert.equal(first.length, 2)
  const again = f.board()
  await again.load()
  assert.deepEqual(again.get().slots, first)
  const succeeded = {
    ...task,
    status: 'succeeded',
    output_assets: ['alpha', 'beta'].map((id) => ({
      ...frame(),
      id,
      kind: 'output',
      project_id: f.pid,
      parent_asset_id: 'source',
      source_task_id: 'task1',
    })),
  }
  again.reconcile([succeeded], render)
  again.reconcile([succeeded], render)
  assert.equal(again.get().slots.length, 0)
  assert.equal(again.get().edges.length, 2)
  assert.equal(again.get().nodes.length, 3)
  assert.equal(first[0].x, again.get().nodes[1].x)
  assert.ok(again.undo())
  assert.equal(again.get().edges.length, 0)
  assert.ok(again.undo(true))
  assert.equal(again.get().edges.length, 2)
  await again.flush()
  const reload = f.board()
  await reload.load()
  assert.equal(reload.get().slots.length, 0)
  assert.equal(reload.get().nodes.length, 3)
  reload.reconcile([{ ...task, id: 'failed' }], render)
  reload.reconcile([{ ...task, id: 'failed', status: 'failed' }], render)
  assert.deepEqual(reload.get().slots, [])
})
test('a small display re-frames a desktop scene without saving or overwriting a deliberate viewport', async () => {
  const f = fixture('phone')
  const desktop = f.board()
  await desktop.load()
  desktop.size = { width: 1500, height: 880 }
  const viewport = { x: 920, y: 310, zoom: 1 }
  desktop.view(viewport)
  await desktop.flush()
  const phone = f.board()
  await phone.load()
  phone.present({ width: 360, height: 780 })
  assert.ok(phone.get().viewport.x < 360)
  assert.equal(phone.dirty, false)
  assert.equal(f.calls.length, 1)
  const original = f.board()
  await original.load()
  original.present(desktop.size)
  assert.deepEqual(original.get().viewport, viewport)
})
