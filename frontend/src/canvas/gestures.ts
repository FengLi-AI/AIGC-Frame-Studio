import { useEffect, useRef, useState, type RefObject, type PointerEvent as ReactPointer } from 'react'
import { useStore } from 'zustand'
import { ASSET_DRAG_TYPE, PRODUCT_NAME } from '../core/brand'
import type { CanvasNode, CanvasViewport } from '../types'
import { clamp, imageFiles, isTyping } from '../core/util'
import { notify, report } from '../core/session'
import {
  bounds,
  duplicate,
  intersects,
  rect,
  resized,
  snap,
  world,
  zoomAt,
  type Point,
  type Guide,
  type Rect,
} from './geometry'
import type { BoardDocument } from './document'
import { uploadFiles } from '../studio/actions'

export type Tool = 'select' | 'hand'
type Drag = {
  id: number
  start: Point
  current: Point
  viewport: CanvasViewport
  type: 'move' | 'pan' | 'box' | 'resize'
  original: CanvasNode[]
  items: CanvasNode[]
  copies: boolean
  selection: string[]
  corner?: string
  moved?: boolean
  clicked?: string
  toggle?: boolean
  preview?: CanvasNode[]
}
type Pinch = { center: Point; distance: number; start: CanvasViewport }
function selectedNodes(doc: BoardDocument) {
  const s = doc.get()
  return s.nodes.filter((n) => s.selected.includes(n.id))
}
export function removeSelected(doc: BoardDocument) {
  if (!doc.remove(doc.get().selected)) notify('已保存的画布需要保留至少一张图。', true)
}
export function useGestures(
  doc: BoardDocument,
  stage: RefObject<HTMLDivElement>,
  snapping: boolean,
  escape: () => void,
  imageClick?: (node: CanvasNode, point: Point, modifier: boolean) => void,
) {
  const [tool, setTool] = useState<Tool>('select')
  const [space, setSpace] = useState(false)
  const state = useStore(doc.store)
  const drag = useRef<Drag>()
  const touches = useRef(new Map<number, Point>())
  const pinch = useRef<Pinch>()
  const [marquee, setMarquee] = useState<Rect>()
  const [ghosts, setGhosts] = useState<CanvasNode[]>([])
  const [guides, setGuides] = useState<Guide[]>([])
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState(false)
  const [moving, setMoving] = useState(false)
  const latest = useRef(escape)
  latest.current = escape
  const hand = tool === 'hand' || space
  const clipboard = useRef<CanvasNode[]>([])
  const copyText = () => `${PRODUCT_NAME} / ` + clipboard.current.map((n) => n.title).join(', ')
  const picked = state.nodes.filter((n) => state.selected.includes(n.id))
  const place = (event: { clientX: number; clientY: number }) => {
    const r = stage.current!.getBoundingClientRect()
    return { x: event.clientX - r.left, y: event.clientY - r.top }
  }
  const upload = async (files: File[], point?: Point) => {
    if (!files.length) return
    setBusy(true)
    try {
      const assets = await uploadFiles(doc.pid, files)
      if (assets.length) {
        doc.insert(assets, point)
        if (assets.length > 1) doc.focus()
      }
    } catch (error) {
      report(error)
    } finally {
      setBusy(false)
    }
  }
  const addCopies = (items: CanvasNode[]) => {
    const copies = duplicate(items, 32 / doc.get().viewport.zoom)
    doc.updateNodes(
      [...doc.get().nodes, ...copies],
      copies.map((n) => n.id),
    )
  }
  function reset() {
    drag.current = undefined
    setGhosts([])
    setGuides([])
    setMarquee(undefined)
    setMoving(false)
  }
  useEffect(() => {
    const el = stage.current!
    const observer = new ResizeObserver(() => {
      if (el.isConnected && el.clientWidth > 0 && el.clientHeight > 0)
        doc.size = { width: el.clientWidth, height: el.clientHeight }
    })
    observer.observe(el)
    let gestureZoom = 1
    const wheel = (event: WheelEvent) => {
      if ((event.target as Element)?.closest('button,.popup,.board-overlay')) return
      event.preventDefault()
      if (drag.current) return
      const v = doc.get().viewport
      const mouse =
        event.deltaMode !== 0 ||
        (!event.deltaX &&
          Number.isInteger(event.deltaY) &&
          Math.abs(event.deltaY) >= 80 &&
          event.deltaY % 10 === 0)
      if (event.metaKey || event.ctrlKey || mouse) {
        const delta = event.deltaMode === 1 ? event.deltaY * 18 : event.deltaY
        doc.view(
          zoomAt(
            v,
            place(event),
            v.zoom * Math.exp(-clamp(delta, -180, 180) * (event.ctrlKey ? 0.01 : 0.002)),
          ),
        )
      } else doc.view({ ...v, x: v.x - event.deltaX, y: v.y - event.deltaY })
    }
    const safariPinch = (event: Event) => {
      event.preventDefault()
      const e = event as Event & { scale: number; clientX: number; clientY: number }
      if (event.type === 'gesturestart') gestureZoom = doc.get().viewport.zoom
      if (e.scale && Number.isFinite(e.clientX))
        doc.view(zoomAt(doc.get().viewport, place(e), gestureZoom * e.scale))
    }
    const keydown = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        isTyping(e.target) ||
        document.querySelector('dialog[open],.popup') ||
        e.isComposing
      )
        return
      const meta = e.metaKey || e.ctrlKey,
        k = e.key.toLowerCase()
      const s = doc.get()
      if (k === 'escape') {
        reset()
        doc.select([])
        latest.current()
        return
      }
      if (drag.current) return
      if (e.code === 'Space' && !meta) {
        if ((e.target as Element)?.closest('button') && e.target !== document.activeElement) return
        e.preventDefault()
        setSpace(true)
        return
      }
      if (meta) {
        if (k === 'z') {
          if (!doc.undo(e.shiftKey) && !e.shiftKey && s.past.length)
            notify('已保存的画布至少需要一张图。', true)
        } else if (k === 'y') doc.undo(true)
        else if (k === 'a') doc.select(s.nodes.map((n) => n.id))
        else if (k === '0') doc.focus()
        else if (k === '1') doc.view(zoomAt(s.viewport, { x: doc.size.width / 2, y: doc.size.height / 2 }, 1))
        else if (k === 'd' && s.selected.length) addCopies(selectedNodes(doc))
        else if (k === 'c' && s.selected.length) {
          clipboard.current = selectedNodes(doc)
          return
        } else if (k === 's') void doc.flush()
        else return
        e.preventDefault()
        return
      }
      if (k === 'v') setTool('select')
      else if (k === 'h') setTool('hand')
      else if ((k === 'delete' || k === 'backspace') && s.selected.length) {
        removeSelected(doc)
        e.preventDefault()
      } else if (k.startsWith('arrow') && s.selected.length) {
        const step = e.shiftKey ? 10 : 1,
          dx = k === 'arrowleft' ? -step : k === 'arrowright' ? step : 0,
          dy = k === 'arrowup' ? -step : k === 'arrowdown' ? step : 0
        e.preventDefault()
        doc.updateNodes(
          s.nodes.map((n) => (s.selected.includes(n.id) ? { ...n, x: n.x + dx, y: n.y + dy } : n)),
        )
      } else if (k === 'f' && s.selected.length) doc.focus(selectedNodes(doc))
    }
    const keyup = (e: KeyboardEvent) => {
      if (e.code === 'Space') setSpace(false)
    }
    const blur = () => {
      setSpace(false)
      reset()
      touches.current.clear()
      pinch.current = undefined
    }
    const paste = (e: ClipboardEvent) => {
      if (isTyping(e.target) || document.querySelector('dialog[open]') || e.defaultPrevented) return
      const files = imageFiles(e.clipboardData?.files ?? [])
      if (files.length) {
        e.preventDefault()
        void upload(files)
      } else if (clipboard.current.length && e.clipboardData?.getData('text/plain') === copyText()) {
        e.preventDefault()
        addCopies(clipboard.current)
      }
    }
    const copy = (e: ClipboardEvent) => {
      if (isTyping(e.target) || document.querySelector('dialog[open]') || !doc.get().selected.length) return
      e.preventDefault()
      clipboard.current = selectedNodes(doc)
      e.clipboardData?.setData('text/plain', copyText())
    }
    el.addEventListener('wheel', wheel, { passive: false })
    for (const type of ['gesturestart', 'gesturechange'])
      el.addEventListener(type, safariPinch, { passive: false })
    window.addEventListener('keydown', keydown)
    window.addEventListener('keyup', keyup)
    window.addEventListener('blur', blur)
    window.addEventListener('paste', paste)
    window.addEventListener('copy', copy)
    return () => {
      observer.disconnect()
      el.removeEventListener('wheel', wheel)
      for (const type of ['gesturestart', 'gesturechange']) el.removeEventListener(type, safariPinch)
      window.removeEventListener('keydown', keydown)
      window.removeEventListener('keyup', keyup)
      window.removeEventListener('blur', blur)
      window.removeEventListener('paste', paste)
      window.removeEventListener('copy', copy)
    }
  }, [doc, stage])
  function begin(event: ReactPointer<HTMLDivElement>) {
    if (event.button !== 0 && event.button !== 1) return
    const el = event.target as Element
    if (!event.currentTarget.contains(el) || el.closest('.board-overlay')) return
    const p = place(event),
      s = doc.get()
    const id = event.pointerId
    const nodeId = el.closest<HTMLElement>('[data-node]')?.dataset.node
    const corner = el.closest<HTMLElement>('[data-corner]')?.dataset.corner
    stage.current!.setPointerCapture(id)
    stage.current!.focus({ preventScroll: true })
    if (event.pointerType === 'touch') {
      touches.current.set(id, p)
      if (touches.current.size >= 2) {
        reset()
        const [a, b] = Array.from(touches.current.values())
        pinch.current = {
          center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
          distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
          start: s.viewport,
        }
        return
      }
    }
    let type: Drag['type'] = 'pan'
    let selection = s.selected
    if (!hand && event.button !== 1) {
      if (nodeId) {
        if (event.shiftKey && !s.selected.includes(nodeId)) selection = [...s.selected, nodeId]
        else if (!s.selected.includes(nodeId)) selection = [nodeId]
        type = corner ? 'resize' : 'move'
      } else {
        type = 'box'
        selection = event.shiftKey ? s.selected : []
      }
      doc.select(selection)
    }
    const original = s.nodes.filter((n) => selection.includes(n.id))
    const copies = event.altKey && type === 'move'
    drag.current = {
      id,
      start: p,
      current: p,
      viewport: s.viewport,
      type,
      original,
      items: copies ? duplicate(original, 0) : original,
      copies,
      selection,
      corner,
      clicked: nodeId,
      toggle: event.shiftKey && !!nodeId && s.selected.includes(nodeId),
    }
  }
  function move(event: ReactPointer<HTMLDivElement>) {
    const p = place(event)
    if (touches.current.has(event.pointerId)) touches.current.set(event.pointerId, p)
    const fingers = pinch.current
    if (fingers && touches.current.size === 2) {
      const [a, b] = Array.from(touches.current.values())
      const changed = zoomAt(
        fingers.start,
        fingers.center,
        (fingers.start.zoom * Math.hypot(a.x - b.x, a.y - b.y)) / fingers.distance,
      )
      doc.view({
        ...changed,
        x: changed.x + (a.x + b.x) / 2 - fingers.center.x,
        y: changed.y + (a.y + b.y) / 2 - fingers.center.y,
      })
      return
    }
    const d = drag.current
    if (!d || d.id !== event.pointerId) return
    if (!d.moved && Math.hypot(p.x - d.start.x, p.y - d.start.y) < 3) return
    d.moved = true
    setMoving(true)
    d.current = p
    const v = d.viewport
    if (d.type === 'pan') {
      doc.view({ ...v, x: v.x + p.x - d.start.x, y: v.y + p.y - d.start.y })
      return
    }
    const here = world(p, v)
    if (d.type === 'box') {
      const box = rect(world(d.start, v), here)
      setMarquee(box)
      doc.select([
        ...new Set([
          ...d.selection,
          ...doc
            .get()
            .nodes.filter((n) => intersects(box, n))
            .map((n) => n.id),
        ]),
      ])
      return
    }
    if (d.type === 'resize') {
      const node = d.original.find((n) => n.id === d.clicked)
      if (node) {
        d.preview = [{ ...node, ...resized(node, d.corner!, here, v.zoom) }]
        setGhosts(d.preview)
      }
      return
    }
    let dx = (p.x - d.start.x) / v.zoom,
      dy = (p.y - d.start.y) / v.zoom
    const lock = event.shiftKey ? (Math.abs(dx) > Math.abs(dy) ? 'y' : 'x') : undefined
    if (lock === 'y') dy = 0
    if (lock === 'x') dx = 0
    if (snapping && !event.metaKey && !event.ctrlKey) {
      const box = bounds(d.items)
      const others = doc.get().nodes.filter((n) => d.copies || !d.selection.includes(n.id))
      const result = snap({ ...box, x: box.x + dx, y: box.y + dy }, others, v.zoom, lock)
      dx += result.adjustment.x
      dy += result.adjustment.y
      setGuides(result.guides)
    } else setGuides([])
    d.preview = d.items.map((n) => ({ ...n, x: n.x + dx, y: n.y + dy }))
    setGhosts(d.preview)
  }
  function end(event: ReactPointer<HTMLDivElement>) {
    touches.current.delete(event.pointerId)
    if (touches.current.size < 2) pinch.current = undefined
    const d = drag.current
    if (!d || event.pointerId !== d.id) return
    // A final pointer move and pointerup can arrive in the same React frame.
    // Consume the drag transaction directly rather than the last rendered preview.
    const p = place(event)
    if (p.x !== d.current.x || p.y !== d.current.y) move(event)
    if (d.moved && d.preview?.length) {
      const nodes = doc.get().nodes
      const moved = new Map(d.preview.map((n) => [n.id, n]))
      doc.updateNodes(
        d.copies ? [...nodes, ...d.preview] : nodes.map((n) => moved.get(n.id) ?? n),
        d.copies ? d.preview.map((n) => n.id) : d.selection,
      )
    } else if (!d.moved && d.type === 'move' && d.clicked) {
      if (d.toggle) doc.select(d.selection.filter((id) => id !== d.clicked))
      else if (!event.shiftKey) {
        doc.select([d.clicked])
        const node = d.original.find((n) => n.id === d.clicked)
        if (node && imageClick && !d.copies) {
          const hit = world(p, d.viewport)
          const x = (hit.x - node.x) / node.width,
            y = (hit.y - node.y) / node.height
          if (x >= 0 && x <= 1 && y >= 0 && y <= 1) imageClick(node, { x, y }, event.metaKey || event.ctrlKey)
        }
      }
    }
    reset()
  }
  const changes = new Map(ghosts.map((n) => [n.id, n]))
  const rendered = drag.current?.copies
    ? [...state.nodes, ...ghosts]
    : state.nodes.map((n) => changes.get(n.id) ?? n)
  return {
    tool,
    setTool,
    hand,
    picked,
    rendered,
    guides,
    marquee,
    busy,
    moving,
    over,
    upload,
    clearDrag: () => setOver(false),
    events: {
      onPointerDown: begin,
      onPointerMove: move,
      onPointerUp: end,
      onPointerCancel: (e: ReactPointer) => {
        touches.current.delete(e.pointerId)
        pinch.current = undefined
        reset()
      },
      onDragOver: (e: React.DragEvent) => {
        e.preventDefault()
        setOver(true)
      },
      onDragLeave: (e: React.DragEvent) => {
        if (!(e.relatedTarget instanceof Node && e.currentTarget.contains(e.relatedTarget))) setOver(false)
      },
      onDrop: (e: React.DragEvent) => {
        e.preventDefault()
        setOver(false)
        const pos = world(place(e), doc.get().viewport)
        const id = e.dataTransfer.getData(ASSET_DRAG_TYPE)
        if (id) {
          const node = doc.get().nodes.find((n) => n.asset_id === id)
          if (node) {
            const next = duplicate([node])[0]
            doc.updateNodes([...doc.get().nodes, { ...next, ...pos }], [next.id])
            return
          }
        }
        void upload(imageFiles(e.dataTransfer.files), pos)
      },
    },
  }
}
