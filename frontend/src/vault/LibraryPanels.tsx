import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { ChevronRight, Inbox, Plus, FilePlus2 } from 'lucide-react'
import { api, STREAM } from '../api'
import { refreshVault } from '../core/cache'
import { close, open, useSession, loadDraft, notify, type Overlay } from '../core/session'
import { fileExtension, formatTime } from '../core/util'
import { Dialog, Picture, useJob, Failure, Pending, Empty, Segments } from '../ui/common'
import { Details } from './Details'
import { applyAsset, remix, validateReferenceSlot } from '../studio/actions'
import { FREE } from '../studio/workflows'
import { raw, imageIds, BASE } from '../studio/form'
import { isStyle, itemName, statuses } from './classification'
import type { VaultItem } from '../types'
import './vault.css'

type Layer = Extract<Overlay, { kind: 'my-submissions' | 'reference' | 'library' }>
export default function LibraryPanels({ layer }: { layer: Layer }) {
  if (layer.kind === 'my-submissions') return <MySubmissions />
  if (layer.kind === 'reference') return <Reference item={layer.item} />
  return <LibraryItem id={layer.id} />
}

function LibraryItem({ id }: { id: string }) {
  const detail = useQuery({
    queryKey: ['library-item', id],
    queryFn: ({ signal }) => api.libraryItem(id, signal),
    retry: false,
    refetchOnMount: 'always',
  })
  if (detail.isSuccess && !detail.isFetching)
    return <Details items={[detail.data]} index={0} select={() => close()} />
  return (
    <Dialog title="库内原作" onClose={() => close()}>
      <div className="dialog-content">
        {detail.isError ? <Failure error={detail.error} retry={detail.refetch} /> : <Pending />}
      </div>
    </Dialog>
  )
}
function Reference({ item }: { item: VaultItem }) {
  const { busy, run } = useJob()
  const active = useSession((s) => s.drafts[STREAM])
  const draft = active?.template === FREE ? active : loadDraft(STREAM, FREE)
  const count = imageIds(draft.values).length
  const prompt = raw(draft.values.prompt)
  const exists = count > 0 || !!prompt || !!draft.model
  const check = useQuery({
    queryKey: ['reference-slot', draft.model, count, draft.values.mode, !!draft.values[BASE]],
    queryFn: async () => {
      await validateReferenceSlot(draft)
      return true
    },
    retry: false,
    enabled: exists,
    gcTime: 0,
  })
  return (
    <Dialog title="设为参考图" onClose={() => close()} busy={busy}>
      <div className="dialog-content reference-choice">
        <div className="row">
          <Picture url={item.url} alt={itemName(item)} />
          <div>
            <strong>{itemName(item)}</strong>
            <p>只带入图片，不复制原作的提示词和参数。</p>
          </div>
        </div>
        {exists && check.error && (
          <div className="form-error" role="alert">
            {check.error.message}
          </div>
        )}
        {exists && (
          <button
            disabled={busy || !check.isSuccess || check.isFetching}
            onClick={() => void run(() => remix(item, true))}
          >
            <Plus />
            <span>
              <strong>追加到{active?.template === FREE ? '当前稿' : '自由创作草稿'}</strong>
              <small className="ellipsis">
                {count} 张参考图 · {prompt || '未填写描述'}
              </small>
            </span>
            <ChevronRight />
          </button>
        )}
        <button disabled={busy} onClick={() => void run(() => remix(item, true, true))}>
          <FilePlus2 />
          <span>
            <strong>用这张图新建</strong>
            <small>{exists ? '清空输入和旧图，可用「上一稿」找回。' : '从空白的自由创作开始。'}</small>
          </span>
          <ChevronRight />
        </button>
      </div>
    </Dialog>
  )
}
function MySubmissions() {
  const [tab, setTab] = useState('all')
  const actor = useSession((s) => s.role + '.' + s.name)
  const list = useQuery({
    queryKey: ['my-submissions', actor],
    queryFn: ({ signal }) => api.mySubmissions(signal),
    refetchInterval: 30000,
  })
  const { busy, run } = useJob()
  const rows = (list.data || []).filter((r) => tab === 'all' || r.status === tab)
  function resubmit(item: VaultItem) {
    if (isStyle(item) && item.source_asset_id) {
      open({
        kind: 'publish',
        assetId: item.source_asset_id,
        title: item.preset_name ?? undefined,
        url: item.url,
      })
      return
    }
    open({
      kind: 'confirm',
      title: '再次提交这张图？',
      message: '沿用原图发起一份新的入库申请，原记录会保留。',
      action: '重新申请',
      confirm: async () => {
        if (item.source_asset_id) await applyAsset(item.source_asset_id)
        else {
          const file = await api.file(item.url)
          await api.uploadReference(
            new File([file], item.id + '.' + fileExtension(file.type), { type: file.type }),
          )
          refreshVault()
          notify('参考图已重新提交')
        }
      },
    })
  }
  return (
    <Dialog title="我的申请" onClose={() => close()} className="my-submissions" busy={busy}>
      <div className="dialog-content">
        <Segments
          label="申请状态"
          value={tab}
          onChange={setTab}
          options={['all', 'pending', 'approved', 'rejected'].map((value) => ({
            value,
            label: value === 'all' ? '全部' : statuses[value as VaultItem['status']],
          }))}
        />
        {list.error ? (
          <Failure error={list.error} retry={list.refetch} />
        ) : list.isPending ? (
          <Pending />
        ) : rows.length ? (
          rows.map((item) => (
            <article className="request-entry" key={item.id}>
              {item.status === 'archived' ? (
                <span className="request-thumb" />
              ) : (
                <button
                  className="request-thumb"
                  onClick={() =>
                    open({
                      kind: 'preview',
                      url: item.url,
                      title: itemName(item),
                      restricted: item.status !== 'approved',
                    })
                  }
                >
                  <Picture url={item.url} alt={itemName(item)} restricted={item.status !== 'approved'} lazy />
                </button>
              )}
              <div className="fill">
                <div className="row">
                  <span className={'request-state ' + item.status}>{statuses[item.status]}</span>
                  <small>
                    {isStyle(item)
                      ? '团队模板'
                      : item.source_type === 'local_upload'
                        ? '本地参考'
                        : '作品入库'}{' '}
                    · {formatTime(item.created_at)}
                  </small>
                </div>
                <strong>{itemName(item)}</strong>
                {item.reject_reason && <p>退回原因　{item.reject_reason}</p>}
              </div>
              {item.status === 'approved' && (
                <button className="btn small" onClick={() => open({ kind: 'library', id: item.id })}>
                  查看原作
                </button>
              )}
              {item.status === 'rejected' && (
                <button className="btn small" onClick={() => void run(async () => resubmit(item))}>
                  重新申请
                </button>
              )}
            </article>
          ))
        ) : (
          <Empty title="当前没有申请" icon={<Inbox />} detail="作品入库和团队模板申请会列在这里。" />
        )}
      </div>
    </Dialog>
  )
}
