import { useState, useEffect } from 'react'
import { useQuery } from '@tanstack/react-query'
import { Archive, CheckCheck, List, Images, ChevronLeft, ChevronRight, RotateCw } from 'lucide-react'
import { api, type QueueFilters } from '../api'
import type { VaultItem } from '../types'
import { useSession, open } from '../core/session'
import { formatTime, read, write, dimensions } from '../core/util'
import { Empty, Failure, IconButton, Pending, Picture, Segments, Select } from '../ui/common'
import { Artwork } from './Details'
import { ReviewForm } from './ReviewForm'
import { isStyle, itemName, statuses, reviewKey, safeReview } from './classification'
import './vault.css'
import './review.css'

type Status = NonNullable<QueueFilters['status']>
type Kind = NonNullable<QueueFilters['submission_type']>
export default function Review() {
  const [status, chooseStatus] = useState<Status>('pending')
  const [kind, chooseKind] = useState<Kind>('all')
  const [selected, select] = useState('')
  const [view, setView] = useState(() => read<'large' | 'list'>('aigc.v21.reviewView', 'large'))
  const role = useSession((s) => s.role),
    name = useSession((s) => s.name)
  const queue = useQuery({
    queryKey: ['queue', { name, role }, status, ...(kind !== 'all' ? [kind] : [])],
    queryFn: ({ signal }) => api.queue({ status, submission_type: kind }, signal),
    enabled: role !== 'member',
    refetchOnMount: 'always',
    refetchInterval: 30000,
  })
  const items = queue.data?.items || []
  const index = Math.max(
    0,
    items.findIndex((i) => i.id === selected),
  )
  const item = items[index]
  // Retain the visible submission when the background refresh prepends new work.
  useEffect(() => {
    if (item && item.id !== selected) select(item.id)
  }, [item?.id, selected])
  function localEdits(entry: VaultItem) {
    if (entry.status !== 'pending') return
    const raw = read(reviewKey(role + '.' + name, entry), null)
    if (raw) return safeReview(raw, entry)
  }
  useEffect(() => {
    if (view !== 'large') return
    const move = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.altKey ||
        e.isComposing ||
        e.ctrlKey ||
        e.metaKey ||
        !item ||
        document.querySelector('dialog[open],[role="listbox"],[role="menu"]')
      )
        return
      if ((e.target as Element)?.closest?.('input,textarea,select,button,[contenteditable]')) return
      const next = items[index + (e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0)]
      if (next && item.id !== next.id) {
        e.preventDefault()
        select(next.id)
      }
    }
    document.addEventListener('keydown', move)
    return () => document.removeEventListener('keydown', move)
  }, [items, index, item, view])
  function viewAs(mode: 'large' | 'list') {
    setView(mode)
    write('aigc.v21.reviewView', mode)
  }
  return (
    <main className="review-page">
      <header className="review-head">
        <h1>入库审批</h1>
        <Segments
          label="审批状态"
          value={status}
          options={[
            { value: 'pending', label: '待审批' + (queue.data ? ' ' + queue.data.pending_count : '') },
            { value: 'approved', label: '已通过' },
            { value: 'rejected', label: '已退回' },
            { value: 'all', label: '全部' },
          ]}
          onChange={(v) => {
            chooseStatus(v)
            select('')
          }}
        />
        <Select
          label="申请类型"
          value={kind}
          options={[
            { value: 'all', label: '全部申请' },
            { value: 'template', label: '风格模板' },
            { value: 'asset', label: '普通资产' },
          ]}
          onChange={(v) => {
            chooseKind(v)
            select('')
          }}
        />
        <Segments
          label="审批视图"
          options={[
            { value: 'large', label: '大图', icon: <Images /> },
            { value: 'list', label: '列表', icon: <List /> },
          ]}
          value={view}
          onChange={viewAs}
        />
        <IconButton label="刷新审批列表" onClick={() => void queue.refetch()}>
          <RotateCw className={queue.isFetching ? 'spin' : ''} size={16} />
        </IconButton>
      </header>
      {queue.error ? (
        <Failure error={queue.error} retry={() => queue.refetch()} />
      ) : queue.isPending ? (
        <Pending />
      ) : item && view === 'list' ? (
        <div className="review-table scroll">
          {items.map((entry) => {
            const draft = localEdits(entry)
            return (
              <button
                key={entry.id}
                aria-pressed={entry.id === selected}
                onClick={() => {
                  select(entry.id)
                  viewAs('large')
                }}
              >
                {entry.status === 'archived' ? (
                  <Archive />
                ) : (
                  <Picture url={entry.url} restricted={entry.status !== 'approved'} lazy />
                )}
                <div>
                  <strong className="ellipsis">
                    {draft?.name.trim() ||
                      (entry.source_type === 'local_upload'
                        ? '本地参考图 · ' + entry.applicant_name
                        : itemName(entry))}
                  </strong>
                  <small>
                    {draft && <b className="review-local">本机草稿</b>}
                    {isStyle(entry) ? '团队模板' : '普通资产'} ·{' '}
                    {draft?.edits.sub_category || entry.sub_category} · {dimensions(entry)}
                  </small>
                </div>
                <span>{entry.applicant_name}</span>
                <time>{formatTime(entry.created_at)}</time>
                <span>{statuses[entry.status]}</span>
                <ChevronRight size={15} />
              </button>
            )
          })}
        </div>
      ) : item ? (
        <div className="review-layout">
          <aside className="review-list scroll">
            {items.map((entry) => (
              <button key={entry.id} aria-pressed={entry.id === item.id} onClick={() => select(entry.id)}>
                {entry.status === 'archived' ? (
                  <span>
                    <Archive />
                  </span>
                ) : (
                  <Picture url={entry.url} alt="" restricted={entry.status !== 'approved'} lazy />
                )}
                <div>
                  <small>
                    {isStyle(entry) ? '风格模板' : '普通资产'} ·{' '}
                    {entry.id !== item.id && localEdits(entry) ? (
                      <b className="review-local">本机草稿</b>
                    ) : (
                      statuses[entry.status]
                    )}
                  </small>
                  <strong className="ellipsis" title={itemName(entry)}>
                    {itemName(entry)}
                  </strong>
                  <time>
                    {entry.applicant_name} · {formatTime(entry.created_at)}
                  </time>
                </div>
              </button>
            ))}
          </aside>
          <section className="review-main">
            <div className="review-caption">
              <h3 className="ellipsis">{itemName(item)}</h3>
              <IconButton label="上一件" disabled={index === 0} onClick={() => select(items[index - 1].id)}>
                <ChevronLeft />
              </IconButton>
              <span className="numeric">
                {index + 1} / {items.length}
              </span>
              <IconButton
                label="下一件"
                disabled={index === items.length - 1}
                onClick={() => select(items[index + 1].id)}
              >
                <ChevronRight />
              </IconButton>
            </div>
            <ReviewArtwork key={item.id} item={item} />
          </section>
          <ReviewForm
            key={[role, name, item.id, item.status].join('.')}
            item={item}
            done={() => select(items[index + 1]?.id || items[index - 1]?.id || '')}
          />
        </div>
      ) : (
        !queue.error && (
          <Empty
            icon={<CheckCheck />}
            title={status === 'pending' ? '当前没有待审批的申请' : '暂无对应的审批记录'}
            detail={
              kind !== 'all'
                ? '可切换到全部申请，检查其他类型。'
                : '提交申请后，原图、参考图和分类建议会一起出现在这里。'
            }
          />
        )
      )}
    </main>
  )
}

function ReviewArtwork({ item }: { item: VaultItem }) {
  const [position, select] = useState(-1)
  const ref = item.reference_assets[position]
  const restricted = item.status !== 'approved'
  if (!item.reference_assets.length || item.status === 'archived') return <Artwork item={item} />
  return (
    <>
      {ref ? (
        <button
          className="vault-art"
          aria-label={'查看' + ref.role}
          onClick={() => open({ kind: 'preview', title: ref.role, url: ref.url, restricted })}
        >
          <Picture url={ref.url} restricted={restricted} alt={ref.role} />
          <span className="art-size numeric">
            {ref.role}
            {ref.width && ref.height ? ' · ' + ref.width + ' × ' + ref.height : ''}
          </span>
        </button>
      ) : (
        <Artwork item={item} />
      )}
      <div className="review-photos" role="group" aria-label="对照配方">
        {[{ role: '成图', url: item.url }, ...item.reference_assets].map(({ role, url }, index) => (
          <button key={url + index} aria-pressed={position === index - 1} onClick={() => select(index - 1)}>
            <Picture url={url} restricted={restricted} />
            {role}
          </button>
        ))}
      </div>
    </>
  )
}
