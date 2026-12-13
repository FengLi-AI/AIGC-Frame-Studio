import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useInfiniteQuery } from '@tanstack/react-query'
import {
  ArrowDownWideNarrow,
  CloudUpload,
  FolderSearch,
  Layers3,
  Plus,
  RotateCw,
  Upload,
  ImagePlus,
} from 'lucide-react'
import { api, type GalleryFilters } from '../api'
import { VAULT_TAXONOMY, type VaultDirection, type VaultItem, type VaultSourceType } from '../types'
import { refreshVault, useDelay } from '../core/cache'
import { snapshot, notify, go, open } from '../core/session'
import { clamp, errorMessage } from '../core/util'
import { Empty, Failure, IconButton, Pending, Picture, SearchBox, Select, useJob } from '../ui/common'
import { Category, Details, Origin, Recipe, VaultActions } from './Details'
import { directions, itemName, sources } from './classification'
import { UploadReview } from './UploadReview'
import './vault.css'

const limit = 24
const channels = (Object.keys(sources) as VaultSourceType[]).map((value) => ({
  value,
  label: sources[value],
}))
const tabs = (Object.keys(directions) as VaultDirection[]).map((value) => ({
  value,
  label: directions[value],
}))
const orders = [
  { value: 'latest', label: '最近入库' },
  { value: 'most_remixed', label: '做同款最多' },
  { value: 'most_downloaded', label: '下载最多' },
] as const

function Work({ item, show, search }: { item: VaultItem; show: () => void; search: (word: string) => void }) {
  const cover = useRef<HTMLButtonElement>(null)
  const timer = useRef<number>()
  const [peek, setPeek] = useState<{ top: number; left: number } | null>(null)
  const stop = () => {
    window.clearTimeout(timer.current)
    setPeek(null)
  }
  useEffect(() => {
    return () => window.clearTimeout(timer.current)
  }, [])
  useEffect(() => {
    if (!peek) return
    const away = (e: Event) => {
      if (!(e.target as Element)?.closest?.('.vault-peek')) stop()
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') stop()
    }
    window.addEventListener('resize', stop)
    document.addEventListener('scroll', away, true)
    document.addEventListener('keydown', escape)
    return () => {
      window.removeEventListener('resize', stop)
      document.removeEventListener('scroll', away, true)
      document.removeEventListener('keydown', escape)
    }
  }, [peek])
  const hover = () => {
    if (!matchMedia('(hover:hover) and (min-width: 1040px)').matches) return
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      if (!cover.current || document.querySelector('dialog[open]')) return
      const rect = cover.current.getBoundingClientRect()
      const left = rect.right + 344 < innerWidth ? rect.right + 8 : rect.left - 338
      if (left < 8) return
      setPeek({ top: clamp(rect.top, 10, innerHeight - Math.min(500, innerHeight - 24) - 10), left })
    }, 420)
  }
  return (
    <article
      className="vault-work"
      onPointerLeave={() => {
        window.clearTimeout(timer.current)
        timer.current = window.setTimeout(stop, 140)
      }}
    >
      <button
        className={'work-cover' + (item.asset_format === 'transparent_png' ? ' alpha' : '')}
        aria-label={'查看配方 · ' + itemName(item)}
        onPointerEnter={hover}
        onFocus={(e) => {
          if (e.target.matches(':focus-visible')) hover()
        }}
        onBlur={stop}
        ref={cover}
        onClick={() => {
          stop()
          show()
        }}
      >
        <Picture lazy url={item.url} alt={itemName(item)} />
        <span>
          {item.source_type === 'template_sync' && <Layers3 size={13} />}
          {sources[item.source_type]}
        </span>
      </button>
      <div className="work-name">
        <button className="ellipsis" title={itemName(item)} onClick={show}>
          {itemName(item)}
        </button>
        <small className="ellipsis">{item.applicant_name}</small>
      </div>
      <div className="work-tags">
        {item.tags.map((tag) => (
          <button key={tag} className="ellipsis" onClick={() => search(tag)}>
            #{tag}
          </button>
        ))}
      </div>
      <VaultActions item={item} compact />
      {peek &&
        createPortal(
          <aside
            className="vault-peek scroll"
            style={peek}
            onPointerEnter={() => window.clearTimeout(timer.current)}
            onPointerLeave={stop}
          >
            <Origin item={item} />
            <Category item={item} />
            <Recipe item={item} />
            <button
              className="btn full"
              onClick={() => {
                stop()
                show()
              }}
            >
              查看完整作品
            </button>
          </aside>,
          document.body,
        )}
    </article>
  )
}

export default function Gallery() {
  const [direction, setDirection] = useState<VaultDirection | ''>('')
  const [category, setCategory] = useState('')
  const [source, setSource] = useState<VaultSourceType | ''>('')
  const [q, setQ] = useState('')
  const [sort, setSort] = useState<NonNullable<GalleryFilters['sort']>>('latest')
  const [selected, select] = useState('')
  const [drag, setDrag] = useState(false)
  const [pending, setPending] = useState<File[]>([])
  const [progress, setProgress] = useState('')
  const [failures, setFailures] = useState<string[]>([])
  const input = useRef<HTMLInputElement>(null)
  const { busy, run } = useJob()
  const filters: GalleryFilters = {
    direction,
    sub_category: category,
    source_type: source,
    sort,
    // Do not replace the grid while a detail dialog (or its nested download
    // menu) is open. Apply any pending search once the reader returns.
    q: useDelay(q.trim(), 230, Boolean(selected)),
  }
  const gallery = useInfiniteQuery({
    queryKey: ['gallery', filters],
    initialPageParam: 0,
    refetchOnMount: 'always',
    queryFn: ({ pageParam, signal }) =>
      api.gallery({ ...filters, offset: pageParam, limit: limit + 1 }, signal),
    getNextPageParam: (last, _pages, offset) => (last.length > limit ? offset + limit : undefined),
  })
  const list = [
    ...new Map(
      (gallery.data?.pages ?? []).flatMap((page) => page.slice(0, limit)).map((item) => [item.id, item]),
    ).values(),
  ]
  const index = list.findIndex((item) => item.id === selected)
  useEffect(() => {
    if (selected && index < 0 && gallery.isSuccess) select('')
  }, [selected, index, gallery.isSuccess])
  const filtered = !!(direction || source || filters.q)
  const reset = () => {
    setDirection('')
    setCategory('')
    setSource('')
    setQ('')
  }
  const preview = (files: FileList) => {
    if (!busy && files.length) setPending(Array.from(files))
  }
  const upload = (images: File[]) => {
    const { role, name } = snapshot()
    void run(async () => {
      const skipped: string[] = []
      setFailures([])
      let count = 0
      for (const [index, file] of images.entries()) {
        if (snapshot().role !== role || snapshot().name !== name) {
          skipped.push('署名已切换，剩余 ' + (images.length - index) + ' 张未上传。')
          break
        }
        setProgress('提交中 ' + (index + 1) + ' / ' + images.length)
        try {
          await api.uploadReference(file)
          count++
        } catch (error) {
          skipped.push(file.name + ' · ' + errorMessage(error))
        }
      }
      if (count) {
        refreshVault()
        notify(count + ' 张参考图已提交审批', false, {
          label: '我的申请',
          run: () => open({ kind: 'my-submissions' }),
        })
      }
      if (skipped.length) notify('部分图片未提交，请检查上传结果。', true)
      setPending([])
      setFailures(skipped)
      setProgress('')
    })
  }
  return (
    <main
      className="workspace scroll vault"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault()
          if (!busy) setDrag(true)
        }
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node)) setDrag(false)
      }}
      onDrop={(e) => {
        e.preventDefault()
        setDrag(false)
        preview(e.dataTransfer.files)
      }}
    >
      <div className="page-wrap">
        <div className="workspace-heading">
          <div>
            <h1>团队资产库</h1>
            <p>查看作品配方，或拖入本地参考图，确认后提交审批。</p>
          </div>
          <div className="row">
            <button className="btn" type="button" onClick={() => open({ kind: 'my-submissions' })}>
              我的申请
            </button>
            <IconButton label="刷新资产库" onClick={() => void gallery.refetch()}>
              <RotateCw size={16} className={gallery.isRefetching ? 'spin' : ''} />
            </IconButton>
            <button className="btn dark" disabled={busy} onClick={() => input.current?.click()}>
              <Upload size={16} />
              {progress || '上传参考图'}
            </button>
            <input
              type="file"
              multiple
              accept="image/png,image/jpeg,image/webp,.jpg,.jpeg,.png,.webp"
              hidden
              ref={input}
              onChange={(e) => {
                if (e.target.files?.length) preview(e.target.files)
                e.target.value = ''
              }}
            />
          </div>
        </div>
        {!!failures.length && (
          <div className="failure" role="alert">
            <div className="fill">
              {failures.map((f, i) => (
                <p key={i}>{f}</p>
              ))}
            </div>
            <button onClick={() => setFailures([])}>收起</button>
          </div>
        )}
        <div className="vault-toolbar">
          <div className="filter-tabs">
            {[{ value: '' as const, label: '全部' }, ...tabs].map((tab) => (
              <button
                key={tab.value}
                aria-pressed={tab.value === direction}
                onClick={() => {
                  setDirection(tab.value)
                  setCategory('')
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          <div className="vault-filters">
            <SearchBox value={q} set={setQ} placeholder="搜索提示词、标签或作者" />
            <Select
              label="作品来源"
              value={source}
              options={[{ value: '', label: '全部来源' }, ...channels]}
              onChange={setSource}
            />
            <Select
              label="资产排序"
              value={sort}
              options={orders.map((o) => ({ ...o, icon: <ArrowDownWideNarrow size={15} /> }))}
              onChange={setSort}
            />
          </div>
        </div>
        {direction && (
          <div className="pills vault-categories">
            {['', ...VAULT_TAXONOMY[direction]].map((t) => (
              <button key={t} aria-pressed={category === t} onClick={() => setCategory(t)}>
                {t || '全部分类'}
              </button>
            ))}
          </div>
        )}
        {gallery.error && <Failure error={gallery.error} retry={() => gallery.refetch()} />}
        {gallery.isPending ? (
          <Pending />
        ) : list.length ? (
          <div className="work-grid">
            {list.map((item) => (
              <Work item={item} key={item.id} show={() => select(item.id)} search={setQ} />
            ))}
          </div>
        ) : (
          !gallery.error && (
            <div className="vault-empty">
              <Empty
                icon={
                  filtered ? (
                    <FolderSearch />
                  ) : (
                    <span className="empty-prints">
                      <i />
                      <i />
                      <i>
                        <ImagePlus />
                      </i>
                    </span>
                  )
                }
                title={filtered ? '没有符合条件的作品' : '还没有入库的作品'}
                detail={
                  filtered
                    ? '试试其他关键词或分类。'
                    : '从创作记录或画布申请入库，总监通过后，作品和配方会出现在这里。'
                }
              >
                {filtered ? (
                  <button className="btn" onClick={reset}>
                    清空筛选
                  </button>
                ) : (
                  <button className="btn" onClick={() => go('history')}>
                    <Plus size={16} />
                    从创作记录选择
                  </button>
                )}
              </Empty>
            </div>
          )
        )}
        {gallery.hasNextPage && (
          <button
            className="btn more"
            disabled={gallery.isFetchingNextPage}
            onClick={() => void gallery.fetchNextPage()}
          >
            {gallery.isFetchingNextPage ? '读取中…' : '加载更多作品'}
          </button>
        )}
      </div>
      {drag && (
        <div className="drop-vault">
          <CloudUpload />
          松开预览参考图，确认后再提交
        </div>
      )}
      {pending.length > 0 && (
        <UploadReview
          files={pending}
          busy={busy}
          progress={progress}
          submit={upload}
          cancel={() => setPending([])}
        />
      )}
      {selected && <Details items={list} index={index} select={select} />}
    </main>
  )
}
