import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Columns2,
  Minus,
  Plus,
  Scan,
  SplitSquareHorizontal,
  Square,
  RotateCcw,
  ChevronLeft,
  ChevronRight,
  Info,
  Crop,
} from 'lucide-react'
import { useAssets } from '../core/cache'
import { useQuery } from '@tanstack/react-query'
import { useOrigin } from '../canvas/useOrigin'
import { Recipe } from '../vault/Details'
import { clamp, dimensions, formatTime, ratioOf } from '../core/util'
import { close, setDraft, snapshot, go, type Overlay } from '../core/session'
import { Dialog, IconButton, Picture, Segments } from './common'
import { AssetActions } from './AssetActions'
import { TaskRecipe } from './Recipe'
import { titleForTask } from '../studio/workflows'
import { taskDraft } from '../studio/form'
import { constrain, fitted, homeView, cropBox, alphaChannel, type Extent } from './viewGeometry'
import { STREAM, api } from '../api'
type ImageSpec = { url: string; title: string; restricted?: boolean; width?: number; height?: number }
function Viewer({
  image,
  before,
  mode,
  requested,
}: {
  image: ImageSpec
  before?: ImageSpec
  mode: string
  requested?: string
}) {
  const [cut, setCut] = useState(50)
  const [background, setBackground] = useState('alpha')
  const [crop, setCrop] = useState(false)
  const stage = useRef<HTMLDivElement>(null)
  const [view, setView] = useState(homeView)
  const [pixelLock, lockPixels] = useState(false)
  const [bounds, setBounds] = useState({ width: 0, height: 0 })
  const [natural, setNatural] = useState<Record<string, Extent>>({})
  const drag = useRef<{ x: number; y: number; startX: number; startY: number; cut: boolean }>()
  const split = !!before && mode === 'split'
  const pair = !!before && mode === 'pair'
  const pane = {
    width: Math.max(1, pair ? (bounds.width - 1) / 2 : bounds.width),
    height: Math.max(1, bounds.height),
  }
  const actual = (item: ImageSpec) =>
    natural[item.url] || { width: item.width || 0, height: item.height || 0 }
  const size = (item: ImageSpec) => fitted(pane, actual(item), bounds.width < 660 ? 9 : 22)
  const primary = size(image)
  const requestCrop = cropBox(actual(image), ratioOf(requested, 0))
  const latest = useRef({ pane, primary })
  useLayoutEffect(() => {
    latest.current = { pane, primary }
    drag.current = undefined
    setView((v) =>
      constrain(
        pixelLock && actual(image).width ? { ...v, zoom: actual(image).width / primary.width } : v,
        pane,
        primary,
      ),
    )
  }, [pane.width, pane.height, primary.width, primary.height, mode, pixelLock])
  useLayoutEffect(() => {
    const el = stage.current!
    const resize = () => setBounds({ width: el.clientWidth, height: el.clientHeight })
    const observer = new ResizeObserver(resize)
    resize()
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  useEffect(() => {
    lockPixels(false)
    setView(homeView)
    setCut(50)
    setCrop(false)
  }, [image.url])
  const zoom = (factor: number, x = 0, y = 0) => {
    lockPixels(false)
    setView((v) => {
      if (!factor) return homeView
      const next = clamp(v.zoom * factor, Math.min(1, v.zoom), Math.max(20, v.zoom))
      const target = { x: x + ((v.x - x) * next) / v.zoom, y: y + ((v.y - y) * next) / v.zoom, zoom: next }
      return constrain(target, latest.current.pane, latest.current.primary)
    })
  }
  useEffect(() => {
    const el = stage.current!
    const wheel = (e: WheelEvent) => {
      e.preventDefault()
      const rect = el.getBoundingClientRect()
      const pw = latest.current.pane.width
      const x = e.clientX - rect.left
      zoom(
        Math.exp(-e.deltaY * 0.002),
        x - (x > pw && pair ? pw : 0) - pw / 2,
        e.clientY - rect.top - rect.height / 2,
      )
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [pair])
  function slide(clientX: number) {
    const r = stage.current!.getBoundingClientRect()
    setCut(clamp(((clientX - r.left) / r.width) * 100, 0, 100))
  }
  function surface(item: ImageSpec) {
    const fit = size(item)
    const clipped = constrain(view, pane, fit)
    return (
      <div
        className="viewer-plane"
        onLoadCapture={(e) => {
          if (e.target instanceof HTMLImageElement && e.target.naturalWidth) {
            const { naturalWidth: width, naturalHeight: height } = e.target
            setNatural((old) => ({ ...old, [item.url]: { width, height } }))
          }
        }}
      >
        <div
          className={'viewer-pixels' + (background === 'alpha' ? ' alpha' : '')}
          style={{
            width: fit.width * clipped.zoom,
            height: fit.height * clipped.zoom,
            transform: 'translate(' + clipped.x + 'px,' + clipped.y + 'px)',
          }}
        >
          <Picture url={item.url} restricted={item.restricted} alt={item.title} />
          {crop && requestCrop && item === image && (
            <span
              className="crop-guide"
              style={{ width: requestCrop.width * 100 + '%', height: requestCrop.height * 100 + '%' }}
            />
          )}
        </div>
      </div>
    )
  }
  return (
    <div className="viewer">
      <div
        className={
          'viewer-stage ' +
          (background === 'alpha' ? 'neutral-matte' : background) +
          (pair ? ' pair' : '') +
          (split ? ' split' : '') +
          (view.zoom > 1 ? ' magnified' : '')
        }
        ref={stage}
        onDoubleClick={() => zoom(view.zoom > 1 ? 0 : 2)}
        onPointerDown={(e) => {
          if (e.button !== 0) return
          const isCut = split && (view.zoom === 1 || !!(e.target as Element).closest('.compare-handle'))
          drag.current = { x: e.clientX, y: e.clientY, startX: view.x, startY: view.y, cut: isCut }
          e.currentTarget.setPointerCapture(e.pointerId)
          if (isCut) slide(e.clientX)
        }}
        onPointerMove={(e) => {
          const d = drag.current
          if (!d) return
          if (d.cut) slide(e.clientX)
          else if (view.zoom > 1)
            setView(
              constrain(
                { ...view, x: d.startX + e.clientX - d.x, y: d.startY + e.clientY - d.y },
                pane,
                primary,
              ),
            )
        }}
        onLostPointerCapture={() => {
          drag.current = undefined
        }}
      >
        {pair && <div className="viewer-half">{surface(before)}</div>}
        <div className="viewer-half">{surface(image)}</div>
        {split && (
          <>
            <div className="viewer-clip" style={{ clipPath: 'inset(0 ' + (100 - cut) + '% 0 0)' }}>
              {surface(before)}
            </div>
            <div
              role="slider"
              aria-label="原图对比位置"
              tabIndex={0}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(cut)}
              className="compare-handle"
              style={{ left: cut + '%' }}
              onKeyDown={(e) => {
                if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
                  e.preventDefault()
                  setCut(clamp(cut + (e.key === 'ArrowLeft' ? -2 : 2), 0, 100))
                }
              }}
            >
              <div>
                <ChevronLeft size={15} />
                <ChevronRight size={15} />
              </div>
            </div>
          </>
        )}
        {(pair || split) && (
          <>
            <span className="corner-label">原图</span>
            <span className="corner-label after">成图</span>
          </>
        )}
      </div>
      <div className="viewer-controls">
        <IconButton label="缩小" disabled={view.zoom <= 1} onClick={() => zoom(0.8)}>
          <Minus size={16} />
        </IconButton>
        <button onClick={() => zoom(0)} title="相对适配比例，点击重置视图" className="numeric">
          {Math.round(view.zoom * 100)}%
        </button>
        <IconButton label="放大" disabled={view.zoom >= 20} onClick={() => zoom(1.25)}>
          <Plus size={16} />
        </IconButton>
        <span className="v-divider" />
        <IconButton label="适合视窗" onClick={() => zoom(0)}>
          <Scan size={16} />
        </IconButton>
        <button
          className="pixel-mode"
          type="button"
          aria-label="按原始像素查看"
          title="成图每个像素对应一个页面像素"
          disabled={!actual(image).width}
          aria-pressed={pixelLock}
          onClick={() => {
            lockPixels(true)
            setView({ x: 0, y: 0, zoom: actual(image).width / primary.width })
          }}
        >
          1:1
        </button>
        {requestCrop && (
          <IconButton
            label={'查看 ' + requested + ' 裁切边界'}
            aria-pressed={crop}
            onClick={() => setCrop(!crop)}
          >
            <Crop size={16} />
          </IconButton>
        )}
        <span className="v-divider" />
        <div role="group" aria-label="预览底色" className="check-colors">
          {['alpha', 'light-matte', 'dark-matte'].map((tone, i) => (
            <button
              type="button"
              key={tone}
              className={tone}
              aria-pressed={background === tone}
              title={['棋盘底', '浅色底', '深色底'][i]}
              aria-label={['棋盘底', '浅色底', '深色底'][i]}
              onClick={() => setBackground(tone)}
            />
          ))}
        </div>
      </div>
    </div>
  )
}
export function Preview({ layer }: { layer: Extract<Overlay, { kind: 'preview' }> }) {
  return (
    <Dialog title={layer.title} className="preview-dialog" onClose={() => close(layer)}>
      <Viewer image={layer} mode="single" />
    </Dialog>
  )
}
export function FileInfo({
  asset,
}: {
  asset: { width: number; height: number; mime_type: string; url: string }
}) {
  const [alpha, set] = useState<boolean | null>(null)
  useEffect(() => {
    set(null)
    if (!/png|webp/.test(asset.mime_type)) return
    const ctrl = new AbortController()
    void api
      .file(asset.url, ctrl.signal)
      .then((b) => b.slice(0, 262144).arrayBuffer())
      .then((data) => {
        if (!ctrl.signal.aborted) set(alphaChannel(new Uint8Array(data)))
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [asset.url, asset.mime_type])
  return (
    <h3>
      {dimensions(asset)}{' '}
      <small>
        {asset.mime_type.split('/')[1].toUpperCase()}
        {alpha === null ? '' : alpha ? ' · 含透明通道' : ' · 不含透明通道'}
      </small>
    </h3>
  )
}
export function Compare({ layer }: { layer: Extract<Overlay, { kind: 'compare' }> }) {
  const { asset, originId } = layer
  const {
    pid,
    origin,
    assets,
    task,
    before: base,
    vaultId,
    label,
    loading,
  } = useOrigin(asset, layer.sourceNode ?? { origin_asset_id: originId }, layer.origin)
  const check = useQuery({
    queryKey: ['library-item', vaultId],
    queryFn: ({ signal }) => api.libraryItem(vaultId!, signal),
    enabled: !!vaultId,
    refetchOnMount: 'always',
    retry: false,
  })
  const item =
    check.isSuccess && !check.isFetching && check.data.status === 'approved' ? check.data : undefined
  const { data: local } = useAssets(asset.project_id)
  const current = local?.find((a) => a.id === asset.id) ?? asset
  const recipeImage=item?.reference_assets.find(ref=>/白模|原图/.test(ref.role))
  const before = layer.before ?? base
  const [mode, setMode] = useState('split')
  const [show, setShow] = useState(true)
  const title = task ? titleForTask(task) : '素材详情'
  const choices = [
    { value: 'single', label: '单图', icon: <Square /> },
    { value: 'split', label: '滑动对比', icon: <SplitSquareHorizontal /> },
    { value: 'pair', label: '并排', icon: <Columns2 /> },
  ]
  return (
    <Dialog
      title={title}
      className="preview-dialog"
      onClose={() => close(layer)}
      tools={
        <>
          {(before||recipeImage) && <Segments value={mode} onChange={setMode} label="对比模式" options={choices} />}
          <IconButton label="显示或隐藏配方" aria-pressed={show} onClick={() => setShow(!show)}>
            <Info />
          </IconButton>
        </>
      }
    >
      <div className="compare-main">
        <Viewer
          image={{ url: current.url, title, width: current.width, height: current.height }}
          requested={task?.inputs.aspect_ratio ? String(task.inputs.aspect_ratio) : undefined}
          before={
            before
              ? { url: before.url, title: '原图', width: before.width, height: before.height }
              : recipeImage ? {url:recipeImage.url,title:recipeImage.role,restricted:true} : undefined
          }
          mode={mode}
        />
        {show && (
          <aside className="recipe-side">
            <div className="recipe-scroll">
              <FileInfo asset={current} />
              <small>{formatTime(current.created_at, true)}</small>
              {before && (
                <div className="original-size">
                  <strong>原图 · {dimensions(before)}</strong>
                  <small>
                    {cropBox(current, before.width / before.height)
                      ? '画幅不同，按各自比例居中显示'
                      : '两图等比居中，缩放同步'}
                  </small>
                </div>
              )}
              {task &&
                !!(task.inputs.aspect_ratio || task.inputs.resolution || task.inputs.new_resolution) && (
                  <div className="row">
                    <strong>请求规格</strong>
                    <span className="tag">
                      {[task.inputs.aspect_ratio, task.inputs.resolution || task.inputs.new_resolution]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </div>
                )}
              {item ? (
                <div className="recipe-source">
                  <strong>{item.preset_name || item.sub_category} · 已入库</strong>
                  <small>
                    {item.applicant_name} ·{' '}
                    {item.source_type === 'local_upload' ? '团队参考图' : label || '团队资产库'}
                  </small>
                </div>
              ) : vaultId ? (
                <small>
                  {check.isError ? '暂时无法查看库内原作，请检查网络或下架状态。' : '正在核对入库状态…'}
                </small>
              ) : origin && label ? (
                <small>来自 · {label}</small>
              ) : null}
              {task ? (
                <TaskRecipe task={task} assets={assets} />
              ) : item ? (
                <Recipe item={item} />
              ) : (
                !vaultId && (
                  <small>
                    {loading
                      ? '正在查找素材来源…'
                      : originId
                        ? '原任务已不可访问，保留当前画布副本。'
                        : '上传图片或早期导入的图层未记录生成配方。'}
                  </small>
                )
              )}
            </div>
            {task && (
              <button
                className="btn dark"
                onClick={() => {
                  if (pid === STREAM && snapshot().page === 'canvas') go('create')
                  else if (pid !== STREAM && snapshot().project !== pid) go('canvas', { project: pid })
                  setDraft(pid, taskDraft(task), true)
                  close(layer)
                }}
              >
                <RotateCcw size={15} />
                {pid !== STREAM && pid !== asset.project_id ? '回原项目复用' : '复用参数'}
              </button>
            )}
            <AssetActions
              asset={current}
              task={task}
              detail
              origin={origin}
              sourceNode={layer.sourceNode}
              vaultId={vaultId}
            />
          </aside>
        )}
      </div>
    </Dialog>
  )
}
