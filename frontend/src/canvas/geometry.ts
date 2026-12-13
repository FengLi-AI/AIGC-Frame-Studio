import type { Asset, CanvasNode, CanvasEdge, CanvasViewport as View } from '../types.ts'
import { clamp, uid } from '../core/util.ts'

export type Point = { x: number; y: number }
export type Size = { width: number; height: number }
export type Rect = Point & Size
export type Scene = { nodes: CanvasNode[]; edges: CanvasEdge[] }
export type Slot = Rect & { task: string; index: number; source?: string; label: string }
export type Guide = { axis: 'x' | 'y'; line: number; start: number; end: number; gap?: boolean }
export const center = (r: Rect) => ({ x: r.x + r.width / 2, y: r.y + r.height / 2 })
export const rect = (a: Point, b: Point) => ({
  x: Math.min(a.x, b.x),
  y: Math.min(a.y, b.y),
  width: Math.abs(a.x - b.x),
  height: Math.abs(a.y - b.y),
})
export const intersects = (a: Rect, b: Rect, gap = 0) =>
  a.x < b.x + b.width + gap &&
  a.x + a.width + gap > b.x &&
  a.y < b.y + b.height + gap &&
  a.y + a.height + gap > b.y
export const world = (p: Point, v: View) => ({ x: (p.x - v.x) / v.zoom, y: (p.y - v.y) / v.zoom })
export function bounds(nodes: Rect[]): Rect {
  if (!nodes.length) return { x: 0, y: 0, width: 0, height: 0 }
  const x = Math.min(...nodes.map((n) => n.x)),
    y = Math.min(...nodes.map((n) => n.y))
  return {
    x,
    y,
    width: Math.max(...nodes.map((n) => n.x + n.width)) - x,
    height: Math.max(...nodes.map((n) => n.y + n.height)) - y,
  }
}
export function zoomAt(v: View, p: Point, zoom: number): View {
  const z = clamp(zoom, 0.025, 12)
  return { x: p.x - ((p.x - v.x) * z) / v.zoom, y: p.y - ((p.y - v.y) * z) / v.zoom, zoom: z }
}
export function fit(nodes: Rect[], size: Size, pad = 66, max = 1.4): View {
  const r = bounds(nodes)
  if (!r.width || !r.height) return { x: 0, y: 0, zoom: 1 }
  const zoom = clamp(
    Math.min((size.width - pad * 2) / r.width, (size.height - pad * 2) / r.height),
    0.025,
    max,
  )
  const c = center(r)
  return { x: size.width / 2 - c.x * zoom, y: size.height / 2 - c.y * zoom, zoom }
}
export function dimension(ratio: number, max = 360) {
  if (!(ratio > 0 && Number.isFinite(ratio))) ratio = 1
  return ratio > 1 ? { width: max, height: max / ratio } : { width: max * ratio, height: max }
}
export const sizeFor = (a: Asset) => dimension(a.width / a.height)
export function nodeFrom(asset: Asset, place: Rect, name?: string): CanvasNode {
  return {
    id: uid('node'),
    url: asset.url,
    asset_id: asset.id,
    kind: asset.kind,
    title: name || (asset.kind === 'upload' ? '导入图片' : '生成方案'),
    mime_type: asset.mime_type,
    task_id: asset.source_task_id,
    parent_asset_id: asset.parent_asset_id,
    x: place.x,
    y: place.y,
    width: place.width,
    height: place.height,
  }
}
export function edge(source: string, target: string, label: string): CanvasEdge {
  return { id: uid('edge'), source, target, label }
}
export function curve(a: Rect, b: Rect) {
  const reverse = center(b).x < center(a).x
  const x1 = a.x + (reverse ? 0 : a.width),
    y1 = a.y + a.height / 2
  const x2 = b.x + (reverse ? b.width : 0),
    y2 = b.y + b.height / 2
  const bend = Math.max(25, Math.abs(x2 - x1) / 2) * (reverse ? -1 : 1)
  return (
    'M' + x1 + ' ' + y1 + ' C' + (x1 + bend) + ' ' + y1 + ' ' + (x2 - bend) + ' ' + y2 + ' ' + x2 + ' ' + y2
  )
}
export function vacant(
  size: Size,
  obstacles: Rect[],
  start: Point,
  direction: 'down' | 'right' = 'down',
  gap = 36,
): Rect {
  const placed = { x: start.x, y: start.y, ...size }
  // Jump past colliding obstacles along one axis. The coordinate strictly
  // increases, so each obstacle can displace the item at most once.
  for (let i = 0; i <= obstacles.length; i++) {
    const collision = obstacles.find((n) => intersects(n, placed, gap - 0.001))
    if (!collision) break
    if (direction === 'down') placed.y = collision.y + collision.height + gap
    else placed.x = collision.x + collision.width + gap
  }
  return placed
}
export function planSlots(
  count: number,
  size: Size,
  obstacles: Rect[],
  anchor?: Rect,
  origin: Point = { x: 0, y: 0 },
) {
  let start = anchor ? { x: anchor.x + anchor.width + 62, y: anchor.y } : origin
  const result: Rect[] = []
  for (let i = 0; i < count; i++) {
    const slot = vacant(size, [...obstacles, ...result], start, anchor ? 'down' : 'right')
    result.push(slot)
    start = anchor ? { x: slot.x, y: slot.y + slot.height + 36 } : { x: slot.x + slot.width + 36, y: slot.y }
  }
  return result
}
export function resized(box: Rect, corner: string, p: Point, zoom: number): Rect {
  const left = corner.includes('w'),
    top = corner.includes('n')
  const ax = left ? box.x + box.width : box.x,
    ay = top ? box.y + box.height : box.y
  const dx = (p.x - ax) * (left ? -1 : 1),
    dy = (p.y - ay) * (top ? -1 : 1)
  const scale = Math.max(
    24 / zoom / Math.max(box.width, box.height),
    (dx * box.width + dy * box.height) / (box.width ** 2 + box.height ** 2),
  )
  const width = box.width * scale,
    height = box.height * scale
  return { x: ax - (left ? width : 0), y: ay - (top ? height : 0), width, height }
}
export function snap(rect: Rect, others: Rect[], zoom: number, lock?: 'x' | 'y') {
  const guides: Guide[] = []
  const adjustment = { x: 0, y: 0 }
  for (const axis of ['x', 'y'] as const) {
    if (axis === lock) continue
    const dim = axis === 'x' ? 'width' : 'height',
      other = axis === 'x' ? 'y' : 'x',
      cross = axis === 'x' ? 'height' : 'width'
    let best = 7 / zoom,
      guide: Guide | undefined
    for (const n of others) {
      const near = n[other] <= rect[other] + rect[cross] + 60 && n[other] + n[cross] >= rect[other] - 60
      const pairs = [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
        ...(near
          ? [
              [0, 1, 36],
              [1, 0, -36],
            ]
          : [
              [0, 1],
              [1, 0],
            ]),
      ]
      for (const [here, there, gap = 0] of pairs) {
        const line = n[axis] + n[dim] * there + gap
        const distance = line - (rect[axis] + rect[dim] * here)
        if (Math.abs(distance) >= best) continue
        best = Math.abs(distance)
        adjustment[axis] = distance
        guide = {
          axis,
          line,
          start: Math.min(n[other], rect[other]),
          end: Math.max(n[other] + n[cross], rect[other] + rect[cross]),
          gap: !!gap,
        }
      }
    }
    if (guide) guides.push(guide)
  }
  return { adjustment, guides }
}
export function tidy(nodes: CanvasNode[], chosen: string[]) {
  const subset = chosen.length > 1 ? nodes.filter((n) => chosen.includes(n.id)) : nodes
  if (!subset.length) return nodes
  const start = bounds(subset)
  const cols = Math.ceil(Math.sqrt(subset.length))
  const width = Math.max(...subset.map((n) => n.width)) + 48,
    height = Math.max(...subset.map((n) => n.height)) + 48
  const positions = new Map(
    subset.map((n, i) => [
      n.id,
      { x: start.x + (i % cols) * width, y: start.y + Math.floor(i / cols) * height },
    ]),
  )
  return nodes.map((n) => (positions.has(n.id) ? { ...n, ...positions.get(n.id) } : n))
}
export function duplicate(nodes: CanvasNode[], offset = 24) {
  return nodes.map((n) => ({
    ...n,
    x: n.x + offset,
    y: n.y + offset,
    id: uid('node'),
    title: n.title + ' 副本',
  }))
}

type Alignment = 'top' | 'middle' | 'bottom' | 'left' | 'center' | 'right' | 'row' | 'column'
export function alignSelection(nodes: CanvasNode[], selected: string[], kind: Alignment) {
  const group = nodes.filter((n) => selected.includes(n.id))
  if (group.length < 2) return nodes
  const frame = bounds(group)
  if (kind !== 'row' && kind !== 'column') {
    const xAxis = kind === 'left' || kind === 'center' || kind === 'right'
    const fraction = kind === 'left' || kind === 'top' ? 0 : kind === 'center' || kind === 'middle' ? 0.5 : 1
    return nodes.map((n) => {
      if (!selected.includes(n.id)) return n
      const x = xAxis ? frame.x + (frame.width - n.width) * fraction : n.x
      const y = xAxis ? n.y : frame.y + (frame.height - n.height) * fraction
      return n.x === x && n.y === y ? n : { ...n, x, y }
    })
  }
  if (group.length < 3) return nodes
  const axis = kind === 'row' ? 'x' : 'y'
  const extent = kind === 'row' ? 'width' : 'height'
  const order = [...group].sort((a, b) => a[axis] - b[axis])
  const space = frame[extent] - order.reduce((sum, n) => sum + n[extent], 0)
  // Preserve fixed endpoints unless the current images overlap.
  const gap = space >= 0 ? space / (order.length - 1) : 32
  const positions = new Map<string, number>()
  let pos = frame[axis]
  for (const node of order) {
    positions.set(node.id, pos)
    pos += node[extent] + gap
  }
  return nodes.map((n) => (positions.has(n.id) ? { ...n, [axis]: positions.get(n.id)! } : n))
}

export function selectionPlacement(rect: Rect, v: View, size: Size, inset: number, barWidth: number) {
  const x0 = Math.min(inset, size.width * 0.58)
  const available = size.width - x0
  const half = Math.min(barWidth / 2 + 15, available / 2)
  const y = v.y + rect.y * v.zoom
  const bottom = y + rect.height * v.zoom
  const top = y >= 72 ? y - 65 : bottom < size.height - 144 ? bottom + 36 : 14
  return {
    left: clamp(v.x + center(rect).x * v.zoom, x0 + half, size.width - half),
    top: clamp(top, 12, Math.max(12, size.height - 134)),
    maxWidth: Math.max(110, available - 20),
  }
}
