import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { Brush, Eraser, Download, Undo2, Redo2, Trash2, Check } from 'lucide-react'
import { api } from '../api'
import { close, notify, report, snapshot, type Overlay } from '../core/session'
import { mergeAssets, refresh } from '../core/cache'
import { clamp, dimensions, saveFile } from '../core/util'
import { Dialog, IconButton, Segments, useJob } from './common'

type Point = { x: number; y: number }
const drawings = new Map<string, Stroke[]>()
type Stroke = { kind: string; width: number; points: Point[] }
function stroke(ctx: CanvasRenderingContext2D, s: Stroke, tail = false) {
  const points = tail ? s.points.slice(-2) : s.points
  ctx.globalCompositeOperation = s.kind === 'erase' ? 'destination-out' : 'source-over'
  ctx.fillStyle = ctx.strokeStyle = '#fff'
  ctx.lineWidth = s.width
  ctx.lineCap = ctx.lineJoin = 'round'
  ctx.beginPath()
  if (points.length === 1) {
    ctx.arc(points[0].x, points[0].y, s.width / 2, 0, Math.PI * 2)
    ctx.fill()
  } else {
    ctx.moveTo(points[0].x, points[0].y)
    for (const p of points) ctx.lineTo(p.x, p.y)
    ctx.stroke()
  }
  ctx.globalCompositeOperation = 'source-over'
}
function toPng(canvas: HTMLCanvasElement) {
  return new Promise<Blob>((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob ? resolve(blob) : reject(new Error('无法导出遮罩，请检查原图尺寸。'))),
      'image/png',
    ),
  )
}
export default function Mask({ layer }: { layer: Extract<Overlay, { kind: 'mask' }> }) {
  const { asset, mask } = layer
  const { busy, run } = useJob()
  const ref = useRef<HTMLCanvasElement>(null)
  const [tool, setTool] = useState('brush')
  const [tint, setTint] = useState('orange')
  const [inspect, setInspect] = useState(false)
  const size = asset.width
  const maxBrush = Math.max(32, Math.round(size / 3))
  const [width, setWidth] = useState(Math.max(4, Math.round(size / 24)))
  const { role, name } = snapshot()
  const drawingId = JSON.stringify([role, name, asset.project_id, layer.layerKey, asset.id, mask?.id])
  const [done, setDone] = useState<Stroke[]>(() => drawings.get(drawingId) || [])
  useEffect(() => {
    drawings.delete(drawingId)
    if (done.length) drawings.set(drawingId, done)
    if (drawings.size > 15) drawings.delete(drawings.keys().next().value!)
  }, [drawingId, done])
  const [undone, setUndone] = useState<Stroke[]>([])
  const [source, setSource] = useState<HTMLCanvasElement>()
  const [loading, setLoading] = useState(!!mask)
  const [zoom, setZoom] = useState(1)
  const drawing = useRef<Stroke>()
  const cursor = useRef<HTMLDivElement>(null)
  const [error, setError] = useState('')
  useEffect(() => {
    if (!mask) return
    let disposed = false
    const img = new Image()
    img.onload = () => {
      if (disposed) return
      const src = document.createElement('canvas')
      src.width = asset.width
      src.height = asset.height
      const ctx = src.getContext('2d')!
      ctx.drawImage(img, 0, 0, asset.width, asset.height)
      const data = ctx.getImageData(0, 0, asset.width, asset.height)
      for (let i = 0; i < data.data.length; i += 4) {
        const white = data.data[i]
        data.data[i] = data.data[i + 1] = data.data[i + 2] = 255
        data.data[i + 3] = white
      }
      ctx.putImageData(data, 0, 0)
      setSource(src)
      setLoading(false)
    }
    img.onerror = () => {
      setLoading(false)
      setError('上次的遮罩读取失败，可以重新绘制。')
    }
    img.src = mask.url
    return () => {
      disposed = true
    }
  }, [mask, asset])
  useLayoutEffect(() => {
    const ctx = ref.current!.getContext('2d')!
    ctx.clearRect(0, 0, asset.width, asset.height)
    if (source) ctx.drawImage(source, 0, 0)
    for (const s of done)
      if (s.kind === 'clear') ctx.clearRect(0, 0, asset.width, asset.height)
      else stroke(ctx, s)
  }, [done, source, asset])
  function undo() {
    if (done.length) {
      setDone(done.slice(0, -1))
      setUndone([...undone, done[done.length - 1]])
    }
  }
  function redo() {
    if (undone.length) {
      setDone([...done, undone[undone.length - 1]])
      setUndone(undone.slice(0, -1))
    }
  }
  useEffect(() => {
    function keyboard(e: KeyboardEvent) {
      if (busy || drawing.current || loading || e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault()
        e.shiftKey ? redo() : undo()
      } else if (!e.altKey && !e.ctrlKey && !e.metaKey) {
        const key = e.key.toLowerCase()
        if (key === 'b') setTool('brush')
        else if (key === 'e') setTool('erase')
        else if (key === 'm' && !e.repeat) setInspect((value) => !value)
        else if (e.code === 'BracketLeft' || e.code === 'BracketRight') {
          const sign = e.code === 'BracketLeft' ? -1 : 1
          setWidth((w) => clamp(w + sign * Math.max(1, Math.round(w * 0.12)), 1, maxBrush))
        } else return
        e.preventDefault()
      }
    }
    window.addEventListener('keydown', keyboard)
    return () => window.removeEventListener('keydown', keyboard)
  })
  function point(e: React.PointerEvent<HTMLCanvasElement>) {
    const r = e.currentTarget.getBoundingClientRect()
    const x = e.clientX - r.left,
      y = e.clientY - r.top
    if (cursor.current) {
      const d = (width * r.width) / asset.width
      Object.assign(cursor.current.style, {
        left: x + 'px',
        top: y + 'px',
        width: d + 'px',
        height: d + 'px',
      })
    }
    return { x: (x * asset.width) / r.width, y: (y * asset.height) / r.height }
  }
  function commit() {
    const s = drawing.current
    if (s) {
      setDone((prev) => [...prev, s])
      setUndone([])
      drawing.current = undefined
      setError('')
    }
  }
  async function exportFile(download: boolean) {
    const canvas = document.createElement('canvas')
    canvas.width = asset.width
    canvas.height = asset.height
    const ctx = canvas.getContext('2d')!
    ctx.fillStyle = 'black'
    ctx.fillRect(0, 0, canvas.width, canvas.height)
    ctx.drawImage(ref.current!, 0, 0)
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
    let drawn = false
    for (let i = 0; i < data.length; i += 4)
      if (data[i]) {
        drawn = true
        break
      }
    if (!drawn) {
      setError('请先涂抹需要修改的区域。')
      return
    }
    const blob = await toPng(canvas)
    if (download || layer.guidance) {
      saveFile(blob, 'mask-' + asset.id + '.png')
      notify('已导出与底图同尺寸的黑白遮罩')
      return
    }
    const result = await api.upload(
      new File([blob], 'mask.png', { type: 'image/png' }),
      asset.project_id,
      'mask',
      asset.id,
    )
    if (result.width !== asset.width || result.height !== asset.height)
      throw new Error('遮罩尺寸与原图不一致。')
    mergeAssets(asset.project_id, [result])
    refresh('assets')
    drawings.delete(drawingId)
    layer.onSave(result)
    close(layer)
    notify('已保存独立 PNG 遮罩')
  }
  return (
    <Dialog
      title={layer.guidance ? '绘制遮罩 · 仅供下载' : '涂抹遮罩'}
      className="mask-dialog"
      onClose={() => close(layer)}
      busy={busy}
      tools={<small>{dimensions(asset)} px</small>}
    >
      <div className="mask-tools">
        <Segments
          label="画笔工具"
          value={tool}
          onChange={setTool}
          options={[
            { label: '画笔', value: 'brush', icon: <Brush /> },
            { label: '橡皮擦', value: 'erase', icon: <Eraser /> },
          ]}
        />
        <label className="row">
          大小
          <input
            type="range"
            min={1}
            max={maxBrush}
            aria-label="画笔大小"
            value={width}
            onChange={(e) => setWidth(e.target.valueAsNumber)}
          />
          <span className="numeric">{width} px</span>
        </label>
        <div className="row">
          <IconButton label="撤销笔画" disabled={!done.length} onClick={undo}>
            <Undo2 />
          </IconButton>
          <IconButton label="重做笔画" disabled={!undone.length} onClick={redo}>
            <Redo2 />
          </IconButton>
          <IconButton
            label="清空遮罩"
            onClick={() => {
              setDone([...done, { kind: 'clear', points: [], width }])
              setUndone([])
            }}
          >
            <Trash2 />
          </IconButton>
        </div>
        <Segments
          label="遮罩显示"
          value={inspect ? 'mono' : tint}
          onChange={(value) => {
            setInspect(value === 'mono')
            if (value !== 'mono') setTint(value)
          }}
          options={[
            { label: '橙色', value: 'orange', icon: <i className="swatch orange" /> },
            { label: '青色', value: 'cyan', icon: <i className="swatch cyan" /> },
            { label: '黑白', value: 'mono', note: '检查实际遮罩 (M)', icon: <i className="swatch mono" /> },
          ]}
        />
        <span className="fill" />
        <label className="row">
          缩放
          <input
            aria-label="遮罩缩放"
            type="range"
            min={1}
            max={4}
            step={0.25}
            value={zoom}
            onChange={(e) => setZoom(clamp(e.target.valueAsNumber, 1, 4))}
          />
        </label>
      </div>
      <div className="mask-viewport">
        <div className="mask-center" style={{ width: 100 * zoom + '%', height: 100 * zoom + '%' }}>
          <div
            className="mask-image"
            data-preview={inspect ? 'mono' : tint}
            style={{
              aspectRatio: asset.width / asset.height,
              width: 'min(100%, ' + (asset.width / asset.height) * 100 + 'cqh)',
            }}
          >
            <img src={asset.url} alt="遮罩底图" draggable={false} />
            <canvas
              aria-label="涂抹区域"
              width={asset.width}
              height={asset.height}
              ref={ref}
              onPointerDown={(e) => {
                if (loading || busy || !e.isPrimary || e.button !== 0) return
                e.currentTarget.setPointerCapture(e.pointerId)
                drawing.current = { kind: tool, width, points: [point(e)] }
                stroke(e.currentTarget.getContext('2d')!, drawing.current)
              }}
              onPointerMove={(e) => {
                const p = point(e)
                if (!drawing.current || !e.isPrimary) return
                drawing.current.points.push(p)
                stroke(e.currentTarget.getContext('2d')!, drawing.current, true)
              }}
              onPointerUp={commit}
              onLostPointerCapture={commit}
            />
            <div ref={cursor} className="brush-cursor" />
          </div>
        </div>
      </div>
      <footer className="dialog-foot">
        <small className={error ? 'error' : ''}>
          {error ||
            (inspect
              ? '白色是选区，黑色是保留区域。按 M 返回叠加视图。'
              : layer.guidance ||
                (tint === 'orange' ? '橙色' : '青色') + '区域将被修改。按 M 检查黑白遮罩。')}
        </small>
        <span className="fill" />
        {layer.guidance ? (
          <button
            disabled={busy || loading}
            className="btn small"
            onClick={() => {
              close(layer)
              layer.onText?.()
            }}
          >
            改用文字指令
          </button>
        ) : (
          <IconButton
            label="下载遮罩 PNG"
            disabled={busy || loading}
            onClick={() => void run(() => exportFile(true), report)}
          >
            <Download />
          </IconButton>
        )}
        <button
          className="btn primary"
          disabled={busy || loading}
          onClick={() => void run(() => exportFile(false))}
        >
          {layer.guidance ? <Download size={16} /> : <Check size={16} />}
          {busy ? '处理中…' : layer.guidance ? '下载遮罩 PNG' : '应用遮罩'}
        </button>
      </footer>
    </Dialog>
  )
}
