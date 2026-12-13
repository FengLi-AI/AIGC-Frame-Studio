import {
  Check,
  CheckCheck,
  LibraryBig,
  Clock3,
  CloudUpload,
  Download,
  SplitSquareHorizontal,
  Maximize2,
  LayoutPanelTop,
  Bookmark,
  Layers3,
} from 'lucide-react'
import type { CanvasNode, Asset, Task } from '../types'
import { useStatuses } from '../core/cache'
import { open } from '../core/session'
import { mayPublish } from '../core/util'
import { adopt, applyAsset, download, sendToCanvas } from '../studio/actions'
import { IconButton, useJob } from './common'
import { STREAM } from '../api'
import { titleForTask } from '../studio/workflows'

export function PublishActions({
  asset,
  task,
  compact = false,
  vaultId,
}: {
  asset: Asset
  task?: Task
  compact?: boolean
  vaultId?: string
}) {
  const status = useStatuses(asset.project_id).data?.[asset.id]
  const library = vaultId || (status?.status === 'approved' ? status.vault_id : undefined)
  const pending = status?.status === 'pending',
    approved = status?.status === 'approved'
  const canPublish =
    (!vaultId || status?.vault_id === vaultId) &&
    mayPublish(task) &&
    !(status?.submission_type === 'template' && (pending || approved))
  const label = pending
    ? status?.submission_type === 'template'
      ? '模板待审'
      : '待审批'
    : approved
      ? status?.linked_preset_id
        ? '已入库 · 模板'
        : '已入库'
      : status?.status === 'rejected'
        ? '重新申请'
        : '申请入库'
  const { busy, run } = useJob()
  return (
    <>
      {library ? (
        <button
          type="button"
          title="查看库内原作"
          aria-label="查看库内原作"
          className={compact ? 'icon-button approved' : 'btn small approved'}
          onClick={() => open({ kind: 'library', id: library })}
        >
          <LibraryBig />
          {!compact && '库内原作'}
        </button>
      ) : (
        <button
          type="button"
          className={'btn small ' + (approved ? 'approved' : '')}
          title={label}
          disabled={!!(busy || pending || approved)}
          onClick={() => void run(() => applyAsset(asset.id))}
        >
          {pending ? <Clock3 /> : approved ? <CheckCheck /> : <CloudUpload />}
          {busy ? '提交中' : label}
        </button>
      )}
      {canPublish && (
        <button
          type="button"
          className={compact ? 'icon-button' : 'btn small'}
          aria-label="存为风格模板"
          title="存为风格模板"
          onClick={() =>
            open({ kind: 'publish', url: asset.url, assetId: asset.id, title: task && titleForTask(task) })
          }
        >
          <Bookmark />
          {!compact && '存为模板'}
        </button>
      )}
    </>
  )
}
export function AssetActions({
  asset,
  task,
  detail = false,
  before,
  origin,
  sourceNode,
  vaultId,
}: {
  asset: Asset
  task?: Task
  detail?: boolean
  before?: Asset
  origin?: Asset
  sourceNode?: CanvasNode
  vaultId?: string
}) {
  const { busy, run } = useJob()
  const source = origin || asset
  return (
    <div className={'asset-actions' + (detail ? ' expanded' : '')}>
      {!detail && (
        <IconButton
          label={before || source.parent_asset_id || task?.parent_asset_id ? '原图对比' : '查看详情'}
          onClick={() => open({ kind: 'compare', asset, before, origin })}
        >
          {before || source.parent_asset_id || task?.parent_asset_id ? (
            <SplitSquareHorizontal />
          ) : (
            <Maximize2 />
          )}
        </IconButton>
      )}
      <IconButton
        label={asset.is_adopted ? '取消采用' : '标记采用'}
        aria-pressed={asset.is_adopted}
        disabled={busy}
        onClick={() => void run(() => adopt(asset))}
      >
        <Check />
      </IconButton>
      <PublishActions asset={source} task={task} compact={!detail} vaultId={vaultId} />
      <span className="fill" />
      <button
        type="button"
        className={detail ? 'icon-button' : 'btn small send-board'}
        aria-label={asset.project_id === STREAM ? '送入画布' : '添加到画布'}
        title={asset.project_id === STREAM ? '送入画布' : '添加到画布'}
        onClick={() => sendToCanvas(asset, sourceNode)}
      >
        {asset.project_id === STREAM ? <LayoutPanelTop /> : <Layers3 />}
        {!detail && (asset.project_id === STREAM ? '送入画布' : '添加到画布')}
      </button>
      <IconButton label="下载原图" onClick={() => void download(asset.url, asset.id)}>
        <Download />
      </IconButton>
    </div>
  )
}
