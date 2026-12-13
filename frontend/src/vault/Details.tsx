import { useEffect } from 'react'
import {
  Archive,
  Ellipsis,
  ArrowLeft,
  ArrowRight,
  Download,
  ImagePlus,
  Layers3,
  Maximize2,
  PanelsTopLeft,
  ScanLine,
  WandSparkles,
} from 'lucide-react'
import { api } from '../api'
import type { VaultItem } from '../types'
import { refreshVault } from '../core/cache'
import { open, notify, useSession } from '../core/session'
import { dimensions, formatTime } from '../core/util'
import { download, remix } from '../studio/actions'
import { workflowName } from '../studio/workflows'
import { Dialog, IconButton, Picture, Popup, useJob } from '../ui/common'
import { Params, PromptText, Refs } from '../ui/Recipe'
import { canPromote, directions, itemName, sources } from './classification'

export function Origin({ item }: { item: VaultItem }) {
  return (
    <div className="origin-line">
      <span>{sources[item.source_type]}</span>
      <span>{item.applicant_name}</span>
      <time>{formatTime(item.created_at)}</time>
    </div>
  )
}
export function Category({ item }: { item: VaultItem }) {
  return (
    <section className="vault-topic">
      <div className="between">
        <strong>
          {directions[item.direction]} · {item.sub_category}
        </strong>
        <small>{item.status === 'approved' ? '已审核' : item.ai_classified ? 'AI 初分' : '规则初分'}</small>
      </div>
      <div className="vault-tags">
        {item.tags.map((t) => (
          <span key={t} className="tag">
            {t}
          </span>
        ))}
      </div>
    </section>
  )
}
export function Recipe({ item, inlinePrompt = false }: { item: VaultItem; inlinePrompt?: boolean }) {
  return (
    <>
      {item.source_type === 'local_upload' && !item.prompt && (
        <small>本地参考图没有生成配方，可设为参考图继续创作。</small>
      )}
      <PromptText prompt={item.prompt} inline={inlinePrompt} />
      {item.status !== 'archived' && (
        <Refs items={item.reference_assets} restricted={item.status !== 'approved'} />
      )}
      <Params
        values={{
          引擎: item.engine_label,
          工作流: item.template_id && workflowName(item.template_id),
          模型: item.model_id,
          ...item.params,
        }}
      />
    </>
  )
}
export function Artwork({ item }: { item: VaultItem }) {
  if (item.status === 'archived')
    return (
      <div className="vault-art">
        <span>原图已下架</span>
      </div>
    )
  return (
    <button
      className={'vault-art' + (item.asset_format === 'transparent_png' ? ' alpha' : '')}
      aria-label="查看原图"
      onClick={() =>
        open({
          kind: 'preview',
          title: itemName(item),
          url: item.url,
          restricted: item.status !== 'approved',
        })
      }
    >
      <Picture key={item.id} url={item.url} restricted={item.status !== 'approved'} alt={itemName(item)} />
      <span className="art-size numeric">
        {dimensions(item)} ·{' '}
        {item.asset_format === 'transparent_png' ? '透明 PNG' : item.asset_format.toUpperCase()}
      </span>
      <span className="art-expand">
        <Maximize2 size={17} />
      </span>
    </button>
  )
}
export function VaultActions({ item, compact = false }: { item: VaultItem; compact?: boolean }) {
  const role = useSession((s) => s.role)
  const { busy, run } = useJob()
  const refOnly = item.source_type === 'local_upload'
  const archive = () =>
    open({
      kind: 'confirm',
      title: '下架这件作品？',
      message:
        '作品将从团队资产库中移除。' +
        (item.linked_preset_id ? '关联的团队风格模板也会同步下架。' : '') +
        '已导入项目的副本将保留。',
      action: '确认下架',
      confirm: async () => {
        await api.archive(item.id)
        refreshVault()
        notify('已从团队资产库下架')
      },
    })
  return (
    <div className={'vault-actions' + (compact ? ' compact' : '')}>
      <button
        className={'btn ' + (compact ? 'small' : 'dark')}
        disabled={busy}
        onClick={() => (refOnly ? open({ kind: 'reference', item }) : void run(() => remix(item)))}
      >
        {refOnly ? <ImagePlus /> : <WandSparkles />}
        {refOnly ? '设为参考图' : '做同款'}
      </button>
      {!refOnly && (
        <button
          className={compact ? 'icon-button' : 'btn small'}
          aria-label="设为参考图"
          title="设为参考图"
          disabled={busy}
          onClick={() => open({ kind: 'reference', item })}
        >
          <ImagePlus />
          {!compact && '设为参考图'}
        </button>
      )}
      <button
        className={compact ? 'icon-button' : 'btn small'}
        aria-label="导入画布"
        title="导入画布"
        onClick={() => open({ kind: 'send', item })}
      >
        <PanelsTopLeft />
        {!compact && '导入画布'}
      </button>
      {compact ? (
        <IconButton label="下载原图" onClick={() => void download(item.url, item.id, item.id)}>
          <Download />
        </IconButton>
      ) : (
        <Popup label="更多作品操作" align="right" className="icon-button" trigger={<Ellipsis />}>
          {(hide) => (
            <>
              <button
                className="menu-item"
                onClick={() => {
                  hide()
                  void download(item.url, item.id, item.id)
                }}
              >
                <Download />
                下载原图
              </button>
              {item.svg_url && (
                <button
                  className="menu-item"
                  onClick={() => {
                    hide()
                    void download(item.svg_url!, item.id, item.id)
                  }}
                >
                  <ScanLine />
                  下载 SVG
                </button>
              )}
              {role !== 'member' && (
                <>
                  <div className="menu-rule" />
                  <button
                    className="menu-item error"
                    onClick={() => {
                      hide()
                      archive()
                    }}
                  >
                    <Archive />
                    下架作品
                  </button>
                </>
              )}
            </>
          )}
        </Popup>
      )}
      {!compact && (
        <>
          {canPromote(item) && (
            <button
              className="btn full"
              onClick={() =>
                open({
                  kind: 'publish',
                  assetId: item.source_asset_id!,
                  url: item.url,
                  title: workflowName(item.template_id!),
                })
              }
            >
              <Layers3 />
              存为风格模板
            </button>
          )}
        </>
      )}
    </div>
  )
}
export function Details({
  items,
  index,
  select,
}: {
  items: VaultItem[]
  index: number
  select: (id: string) => void
}) {
  const item = items[index]
  const prev = items[index - 1],
    next = items[index + 1]
  useEffect(() => {
    const navigate = (event: KeyboardEvent) => {
      if (
        document.querySelectorAll('dialog[open]').length !== 1 ||
        event.altKey ||
        event.ctrlKey ||
        event.metaKey
      )
        return
      if (event.key === 'ArrowRight' && next) select(next.id)
      if (event.key === 'ArrowLeft' && prev) select(prev.id)
    }
    window.addEventListener('keydown', navigate)
    return () => window.removeEventListener('keydown', navigate)
  }, [prev, next, select])
  if (!item) return null
  return (
    <Dialog
      title={itemName(item)}
      className="vault-details"
      onClose={() => select('')}
      tools={
        items.length > 1 ? (
          <div className="row">
            <IconButton label="上一件" disabled={!prev} onClick={() => select(prev.id)}>
              <ArrowLeft />
            </IconButton>
            <span className="numeric">
              {index + 1} / {items.length}
            </span>
            <IconButton label="下一件" disabled={!next} onClick={() => select(next.id)}>
              <ArrowRight />
            </IconButton>
          </div>
        ) : null
      }
    >
      <div className="vault-detail-body">
        <Artwork item={item} />
        <div className="vault-side" key={item.id}>
          <div className="vault-info scroll">
            <Origin item={item} />
            <Category item={item} />
            <Recipe item={item} />
            <div className="vault-metrics">
              <span>做同款 {item.remix_count}</span>
              <span>设参考 {item.reference_count ?? 0}</span>
              <span>导入画布 {item.canvas_count ?? 0}</span>
              {item.import_count > (item.canvas_count ?? 0) + (item.reference_count ?? 0) && (
                <span title="旧版未区分设为参考与导入画布">
                  历史合计 {item.import_count - (item.canvas_count ?? 0) - (item.reference_count ?? 0)}
                </span>
              )}
              <span>下载 {item.download_count}</span>
            </div>
          </div>
          <VaultActions item={item} />
        </div>
      </div>
    </Dialog>
  )
}
