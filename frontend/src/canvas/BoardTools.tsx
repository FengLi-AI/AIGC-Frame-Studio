import { useEffect, useState } from 'react'
import { useStore } from 'zustand'
import {
  Brush,
  AlignStartVertical,
  AlignEndVertical,
  AlignCenterVertical,
  AlignStartHorizontal,
  AlignEndHorizontal,
  AlignCenterHorizontal,
  AlignHorizontalSpaceBetween,
  AlignVerticalSpaceBetween,
  Check,
  CircleAlert,
  Copy,
  Download,
  Ellipsis,
  Expand,
  Focus,
  Layers3,
  LoaderCircle,
  Minus,
  MousePointer2,
  Orbit,
  PanelTop,
  Plus,
  Redo2,
  Scan,
  Shapes,
  SplitSquareHorizontal,
  Trash2,
  Undo2,
  WandSparkles,
  Hand,
  ImagePlus,
  Magnet,
  Cloud,
} from 'lucide-react'
import type { Asset, CanvasNode, Project, Task } from '../types'
import { api } from '../api'
import { useOrigin } from './useOrigin'
import { useAssets, useTemplates, useModels, useSettings, updateProject } from '../core/cache'
import { open, notify, setDraft, loadDraft } from '../core/session'
import { saveFile } from '../core/util'
import { BASE, MASK, withAnchor, maskCapable } from '../studio/form'
import { FREE, REFINE } from '../studio/workflows'
import { adopt, download } from '../studio/actions'
import { Dialog, IconButton, Popup, useJob } from '../ui/common'
import { PublishActions } from '../ui/AssetActions'
import type { BoardDocument } from './document'
import {
  bounds,
  selectionPlacement,
  alignSelection,
  duplicate,
  tidy,
  zoomAt,
  fit,
  type Size,
} from './geometry'
import { removeSelected, type Tool } from './gestures'

const angles = [
  ['左转 45°', '相机向左环绕 45 度，保持人眼高度，展示空间左侧立面。'],
  ['右转 45°', '相机向右环绕 45 度，保持人眼高度，展示空间右侧立面。'],
  ['正立面全景', '将镜头对准主立面中轴，保持垂直线平行，完整呈现主入口及两侧空间。'],
  ['俯视轴测', '采用正交轴测视图，从上方斜俯视，清晰呈现各展区的关系和动线。'],
  ['鸟瞰视角', '将相机抬高到天花板附近，以广角俯视呈现整个空间的布局与动线。'],
  ['局部特写', '向主体推进相机，近距离呈现主要材质、拼缝与转角收口。'],
  ['日景转夜景', '保持相机不动，呈现蓝调夜景，突出室内暖光和建筑轮廓。'],
  ['自定义视角', ''],
]
export function SaveControl({ doc }: { doc: BoardDocument }) {
  const { phase, revision, error, confirmedAt } = useStore(doc.store)
  const [recent, setRecent] = useState(false)
  const time = confirmedAt ? new Date(confirmedAt).toTimeString().slice(0, 8) : ''
  useEffect(() => {
    const remaining = confirmedAt ? confirmedAt + 4000 - Date.now() : 0
    setRecent(remaining > 0)
    if (remaining <= 0) return
    const timer = window.setTimeout(() => setRecent(false), remaining)
    return () => window.clearTimeout(timer)
  }, [confirmedAt])
  const { busy, run } = useJob()
  const failed = phase === 'error' || phase === 'conflict'
  return (
    <Popup
      label="保存状态"
      className={'save-control' + (failed ? ' error' : '')}
      trigger={
        failed ? (
          <>
            <CircleAlert size={15} />
            {phase === 'conflict' ? '版本冲突' : '未保存'}
          </>
        ) : phase === 'saved' ? (
          <>
            <Cloud size={16} />
            <span>已保存{recent && time && <time className="numeric"> · {time}</time>}</span>
          </>
        ) : (
          <>
            <LoaderCircle size={15} className="spin" />
            保存中
          </>
        )
      }
    >
      {(hide) => (
        <div className="save-details">
          <strong>画布版本 {revision}</strong>
          {confirmedAt && !failed && (
            <p>上次确认保存 · {new Date(confirmedAt).toLocaleString('zh-CN', { hour12: false })}</p>
          )}
          <p>{error || '画布自动保存到本机。切换项目时会立即提交更改。'}</p>
          <button
            className="menu-item"
            onClick={() => {
              saveFile(new Blob([doc.export()], { type: 'application/json' }), doc.pid + '-canvas.json')
              hide()
            }}
          >
            <Download />
            导出当前画布数据
          </button>
          {phase === 'error' && (
            <button
              className="menu-item"
              onClick={() => {
                hide()
                void doc.retry()
              }}
            >
              重新保存
            </button>
          )}
          {phase === 'conflict' && (
            <button
              className="menu-item"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  await doc.preserveBoth()
                  hide()
                  if (!doc.dirty) notify('已保留两个版本的内容')
                })
              }
            >
              保留两份，合并到最新画布
            </button>
          )}
          {failed && (
            <button
              className="menu-item error"
              onClick={() => {
                hide()
                open({
                  kind: 'confirm',
                  title: '重新读取画布',
                  message: '放弃当前未保存的修改，重新读取服务端版本。',
                  action: '放弃修改并读取',
                  confirm: () => doc.load(true),
                })
              }}
            >
              放弃本机更改，重新读取
            </button>
          )}
        </div>
      )}
    </Popup>
  )
}

export function Dock({
  doc,
  tool,
  setTool,
  snapping,
  setSnapping,
  upload,
  compose,
}: {
  doc: BoardDocument
  tool: Tool
  setTool: (tool: Tool) => void
  snapping: boolean
  setSnapping: (s: boolean) => void
  upload: () => void
  compose: () => void
}) {
  const { nodes, selected, past, future } = useStore(doc.store)
  return (
    <div className="board-overlay dock" role="toolbar" aria-label="画布工具">
      <IconButton label="选择与框选 (V)" aria-pressed={tool === 'select'} onClick={() => setTool('select')}>
        <MousePointer2 />
      </IconButton>
      <IconButton label="平移 (H)" aria-pressed={tool === 'hand'} onClick={() => setTool('hand')}>
        <Hand />
      </IconButton>
      <span className="v-divider" />
      <IconButton label="上传图片" onClick={upload}>
        <ImagePlus />
      </IconButton>
      <IconButton
        label="网格整理"
        disabled={nodes.length < 2}
        onClick={() => doc.updateNodes(tidy(nodes, selected))}
      >
        <Shapes />
      </IconButton>
      <IconButton label="对齐吸附" aria-pressed={snapping} onClick={() => setSnapping(!snapping)}>
        <Magnet />
      </IconButton>
      <span className="v-divider" />
      <IconButton
        label="撤销"
        disabled={!past.length}
        onClick={() => {
          if (!doc.undo()) notify('已保存的画布需要保留至少一张图。', true)
        }}
      >
        <Undo2 />
      </IconButton>
      <IconButton label="重做" disabled={!future.length} onClick={() => doc.undo(true)}>
        <Redo2 />
      </IconButton>
      <button className="btn primary small" onClick={compose}>
        <WandSparkles />
        创作
      </button>
    </div>
  )
}
export function Zoom({ doc }: { doc: BoardDocument }) {
  const viewport = useStore(doc.store, (s) => s.viewport)
  const zoom = (z: number) => doc.view(zoomAt(viewport, { x: doc.size.width / 2, y: doc.size.height / 2 }, z))
  return (
    <div className="board-overlay zoom-dock">
      <IconButton label="缩小画布" onClick={() => zoom(viewport.zoom / 1.2)}>
        <Minus size={15} />
      </IconButton>
      <Popup
        label="缩放比例"
        align="right"
        className="numeric"
        trigger={Math.round(viewport.zoom * 100) + '%'}
      >
        {(hide) => (
          <>
            <button
              className="menu-item"
              onClick={() => {
                doc.focus()
                hide()
              }}
            >
              适应画布 <kbd>⌘ 0</kbd>
            </button>
            {[0.25, 0.5, 1, 1.5, 2, 4].map((n) => (
              <button
                key={n}
                className="menu-item"
                onClick={() => {
                  zoom(n)
                  hide()
                }}
              >
                {n * 100}%
              </button>
            ))}
          </>
        )}
      </Popup>
      <IconButton label="放大画布" onClick={() => zoom(viewport.zoom * 1.2)}>
        <Plus size={15} />
      </IconButton>
      <span className="v-divider" />
      <IconButton label="适应画布" onClick={() => doc.focus()}>
        <Scan size={16} />
      </IconButton>
    </div>
  )
}

export function Radar({ doc, size }: { doc: BoardDocument; size: Size }) {
  const { nodes, viewport: v, selected } = useStore(doc.store)
  const mapSize = { width: 166, height: 106 }
  const view = {
    x: -v.x / v.zoom,
    y: -v.y / v.zoom,
    width: size.width / v.zoom,
    height: size.height / v.zoom,
  }
  const transform = fit([...nodes, view], mapSize, 8, 1)
  const { x, y, zoom } = transform
  const position = (e: React.PointerEvent<SVGSVGElement>) => {
    const r = e.currentTarget.getBoundingClientRect()
    doc.panTo({
      x: (((e.clientX - r.left) * mapSize.width) / r.width - x) / zoom,
      y: (((e.clientY - r.top) * mapSize.height) / r.height - y) / zoom,
    })
  }
  return (
    <div className="board-overlay radar">
      <svg
        viewBox="0 0 166 106"
        aria-label="画布导航雷达"
        onPointerDown={(e) => {
          e.currentTarget.setPointerCapture(e.pointerId)
          position(e)
        }}
        onPointerMove={(e) => {
          if (e.buttons === 1) position(e)
        }}
      >
        <g transform={'translate(' + x + ' ' + y + ') scale(' + zoom + ')'}>
          {nodes.map((n) => (
            <rect
              key={n.id}
              x={n.x}
              y={n.y}
              width={n.width}
              height={n.height}
              fill={selected.includes(n.id) ? 'var(--accent)' : 'var(--heavy)'}
            />
          ))}
          <rect
            {...view}
            fill="var(--accent)"
            fillOpacity=".06"
            stroke="var(--accent)"
            strokeWidth={1 / zoom}
          />
        </g>
      </svg>
    </div>
  )
}
export function SelectionTools({
  doc,
  project,
  nodes,
  asset,
  task,
  compose,
  size,
  inset = 0,
}: {
  doc: BoardDocument
  project: Project
  nodes: CanvasNode[]
  asset?: Asset
  task?: Task
  compose: () => void
  size: Size
  inset?: number
}) {
  const { viewport: v } = useStore(doc.store)
  const { busy, run } = useJob()
  const n = nodes[0],
    pid = doc.pid
  const localAssets = useAssets(pid).data
  const { origin, task: originalTask, before, vaultId } = useOrigin(asset, n)
  const templates = useTemplates(),
    settings = useSettings(),
    models = useModels()
  const single = nodes.length === 1 && asset
  const [advanced, setAdvanced] = useState(false)
  const rect = bounds(nodes)
  const position = selectionPlacement(rect, v, size, inset, single ? 470 : 236)
  if (!n) return null
  const tpl = templates.data?.find((t) => t.id === REFINE)
  function edit(mode: string, prompt = '') {
    if (!asset || !tpl) return
    if (!tpl.builtin_routing && mode === 'upscale') {
      notify('当前绑定不支持指定放大尺寸，可使用快捷编辑。', true)
      return
    }
    const target = tpl.builtin_routing ? mode : 'global'
    const draft = withAnchor(loadDraft(pid, REFINE, n.id, target), asset, n.id, tpl)
    setDraft(
      pid,
      { ...draft, values: { ...draft.values, mode: target, ...(prompt ? { prompt } : {}) } },
      true,
    )
    compose()
  }
  function view(prompt: string) {
    if (!asset) return
    const base = withAnchor(loadDraft(pid, FREE, n.id), asset, n.id)
    const ratio = asset.width / asset.height
    setDraft(
      pid,
      {
        ...base,
        label: '空间换视角',
        values: {
          ...base.values,
          batch_size: 1,
          aspect_ratio: ratio > 1.3 ? '16:9' : ratio < 0.86 ? '3:4' : '1:1',
          prompt: prompt ? '保持主体、空间结构和材质风格一致。' + prompt : '',
        },
      },
      true,
    )
    compose()
  }
  function brush() {
    if (!asset || !tpl) return
    const mock = settings.data?.mock_mode || tpl.execution_mode === 'mock'
    const mapped =
      !tpl.builtin_routing &&
      tpl.execution_mode.startsWith('runninghub') &&
      (tpl.field_mappings[MASK] || tpl.field_mappings.mask_image)
    const direct = models.data?.find(maskCapable)
    const last = loadDraft(pid, REFINE, n.id, 'inpaint')
    const prior = loadDraft(pid, REFINE, n.id, 'edit')
    const guidance =
      !mock && !mapped && !direct
        ? '当前渠道不支持选区重绘。可绘制并下载遮罩，或用文字描述修改区域。'
        : undefined
    open({
      kind: 'mask',
      asset,
      guidance,
      layerKey: n.id,
      onText: guidance ? () => edit('edit') : undefined,
      mask: localAssets?.find((a) => a.id === last.values[MASK] && a.parent_asset_id === asset.id),
      onSave: (mask) => {
        setDraft(
          pid,
          {
            ...last,
            model: !mock && !mapped ? (direct?.id ?? '') : '',
            source: n.id,
            values: {
              ...last.values,
              mode: 'inpaint',
              [BASE]: asset.id,
              [MASK]: mask.id,
              prompt: last.values.prompt ?? prior.values.prompt ?? '',
            },
          },
          true,
        )
        compose()
      },
    })
  }
  function duplicateSelected() {
    const added = duplicate(nodes, 32 / v.zoom)
    doc.updateNodes(
      [...doc.get().nodes, ...added],
      added.map((n) => n.id),
    )
  }
  return (
    <div className="board-overlay selection-tools" style={position}>
      {single ? (
        <>
          <button className="tool-label" onClick={() => edit('edit')}>
            <WandSparkles />
            快捷编辑
          </button>
          <IconButton label="高清放大" onClick={() => edit('upscale')}>
            <Expand />
          </IconButton>
          <IconButton label="局部涂抹" onClick={brush}>
            <Brush />
          </IconButton>
          <Popup label="空间换视角" trigger={<Orbit />} className="icon-button">
            {(hide) =>
              angles.map(([name, text]) => (
                <button
                  key={name}
                  className="menu-item"
                  onClick={() => {
                    hide()
                    view(text)
                  }}
                >
                  {name}
                </button>
              ))
            }
          </Popup>
          <span className="v-divider" />
          <IconButton
            label={before ? '原图对比' : '查看详情'}
            onClick={() =>
              open({ kind: 'compare', asset, origin, originId: n.origin_asset_id, sourceNode: n })
            }
          >
            <SplitSquareHorizontal />
          </IconButton>
          <PublishActions asset={origin ?? asset} task={originalTask ?? task} vaultId={vaultId} compact />
          <IconButton label="下载原图" onClick={() => void download(asset.url, asset.id)}>
            <Download />
          </IconButton>
          <Popup label="更多图层操作" align="right" className="icon-button" trigger={<Ellipsis />}>
            {(hide) => (
              <>
                <button
                  className="menu-item"
                  onClick={() => {
                    hide()
                    setDraft(pid, withAnchor(loadDraft(pid, FREE, n.id), asset, n.id), true)
                    compose()
                  }}
                >
                  <ImagePlus />
                  作为自由创作参考图
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    hide()
                    duplicateSelected()
                  }}
                >
                  <Copy />
                  复制图层<kbd>⌘ D</kbd>
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    hide()
                    doc.focus(nodes)
                  }}
                >
                  <Focus />
                  聚焦图层<kbd>F</kbd>
                </button>
                <button
                  className="menu-item"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      await adopt(asset)
                      hide()
                    })
                  }
                >
                  <Check />
                  {asset.is_adopted ? '取消采用' : '标记采用'}
                </button>
                <button
                  className="menu-item"
                  disabled={busy}
                  onClick={() =>
                    void run(async () => {
                      updateProject(await api.updateProject(project.id, { cover_asset_id: asset.id }))
                      hide()
                      notify('项目封面已更新')
                    })
                  }
                >
                  <PanelTop />
                  设为项目封面
                </button>
                <button
                  className="menu-item"
                  onClick={() => {
                    hide()
                    setAdvanced(true)
                  }}
                >
                  <Layers3 />
                  重命名图层
                </button>
                <div className="menu-rule" />
                <button
                  className="menu-item error"
                  onClick={() => {
                    hide()
                    removeSelected(doc)
                  }}
                >
                  <Trash2 />
                  从画布移除
                </button>
              </>
            )}
          </Popup>
          {advanced && <Rename node={n} doc={doc} onClose={() => setAdvanced(false)} />}
        </>
      ) : (
        <>
          <span>{nodes.length} 个图层</span>
          <Popup
            label="对齐与分布"
            panelClass="layer-align"
            trigger={<AlignStartVertical />}
            className="icon-button"
          >
            {(hide) => (
              <>
                {(
                  [
                    ['left', '左侧对齐', AlignStartVertical],
                    ['top', '顶部对齐', AlignStartHorizontal],
                    ['center', '水平居中', AlignCenterVertical],
                    ['middle', '垂直居中', AlignCenterHorizontal],
                    ['right', '右侧对齐', AlignEndVertical],
                    ['bottom', '底部对齐', AlignEndHorizontal],
                    ['row', '水平等间距', AlignHorizontalSpaceBetween],
                    ['column', '垂直等间距', AlignVerticalSpaceBetween],
                  ] as const
                ).map(([mode, title, Icon]) => (
                  <button
                    type="button"
                    className="menu-item"
                    key={mode}
                    disabled={nodes.length < 3 && (mode === 'row' || mode === 'column')}
                    onClick={() => {
                      const all = doc.get().nodes
                      const aligned = alignSelection(
                        all,
                        nodes.map((n) => n.id),
                        mode,
                      )
                      if (aligned.some((n, i) => n.x !== all[i].x || n.y !== all[i].y))
                        doc.updateNodes(aligned)
                      hide()
                    }}
                  >
                    <Icon size={16} />
                    {title}
                  </button>
                ))}
                {nodes.length < 3 && <small>选择 3 个以上图层可调整间距</small>}
              </>
            )}
          </Popup>
          <IconButton label="聚焦选择" onClick={() => doc.focus(nodes)}>
            <Focus />
          </IconButton>
          <IconButton label="复制图层" onClick={duplicateSelected}>
            <Copy />
          </IconButton>
          <IconButton label="从画布移除" onClick={() => removeSelected(doc)}>
            <Trash2 />
          </IconButton>
        </>
      )}
    </div>
  )
}
function Rename({ node, doc, onClose }: { node: CanvasNode; doc: BoardDocument; onClose: () => void }) {
  const [value, set] = useState(node.title)
  return (
    <Dialog title="重命名图层" onClose={onClose}>
      <form
        className="dialog-content"
        onSubmit={(e) => {
          e.preventDefault()
          if (value.trim()) {
            doc.updateNodes(
              doc.get().nodes.map((n) => (n.id === node.id ? { ...n, title: value.trim() } : n)),
            )
            onClose()
          }
        }}
      >
        <input autoFocus aria-label="图层名称" value={value} onChange={(e) => set(e.target.value)} />
        <button className="btn dark" disabled={!value.trim()}>
          保存名称
        </button>
      </form>
    </Dialog>
  )
}
