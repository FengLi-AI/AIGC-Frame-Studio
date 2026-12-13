import { useState, useEffect, useLayoutEffect, useRef } from 'react'
import { ArrowLeft, History as HistoryIcon, Check, RefreshCw, RotateCcw, Maximize2, Copy } from 'lucide-react'
import { STREAM } from '../api'
import type { Asset, Task } from '../types'
import { copy, go, open, setDraft, useSession, setSession } from '../core/session'
import { useTasks, useAssets } from '../core/cache'
import { current, formatTime, dimensions, ratioOf } from '../core/util'
import { Empty, Failure, Pending, Picture, IconButton, SearchBox, Segments, Popup } from '../ui/common'
import { AssetActions } from '../ui/AssetActions'
import { Params, Refs } from '../ui/Recipe'
import { raw, taskDraft, imageIds, BASE, STYLE } from './form'
import { taskEngine, taskStage, elapsed, problem, taskCaption } from './taskStatus'
import { titleForTask } from './workflows'
export function TaskTimer({ task }: { task: Task }) {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!current(task)) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [task.id, task.status])
  return (
    <span className="elapsed">
      {current(task) ? '已等 ' : '用时 '}
      {elapsed(task, now)}
    </span>
  )
}
export function Progress({ task, index = 0 }: { task: Task; index?: number }) {
  return (
    <div className="process" role="status">
      <span className="grain" style={{ animationDelay: -(index % 3) * 0.55 + 's' }} />
      <span className="running-label">{taskStage(task)}</span>
      <small>
        <span className="progress-engine">{taskEngine(task)}　</span>
        <TaskTimer task={task} />
      </small>
    </div>
  )
}
export function Output({ asset, task }: { asset: Asset; task: Task }) {
  return (
    <article className="output">
      <button
        className="output-image"
        title={asset.parent_asset_id || task.parent_asset_id ? '查看详情与原图对比' : '查看成图详情'}
        onClick={() => open({ kind: 'compare', asset })}
      >
        <span
          className="preview-matte alpha"
          style={{
            width: 'min(100%, ' + (100 * asset.width) / asset.height + 'cqh)',
            height: 'min(100%, ' + (100 * asset.height) / asset.width + 'cqw)',
          }}
        >
          <Picture url={asset.url} alt={titleForTask(task)} lazy />
        </span>
        {asset.is_adopted && (
          <span className="adopted">
            <Check size={14} />
            已采用
          </span>
        )}
        <span className="media-info">
          <span>{dimensions(asset)}</span>
          <Maximize2 size={17} />
        </span>
      </button>
      <AssetActions asset={asset} task={task} />
    </article>
  )
}
function Group({ task, adopted }: { task: Task; adopted: boolean }) {
  const prompt = raw(task.inputs.prompt)
  const items = task.output_assets.filter((a) => !adopted || a.is_adopted)
  const inputs = task.effective_inputs
  const count = Number(inputs.batch_size ?? task.inputs.batch_size ?? 1)
  const allAssets = useAssets(task.project_id).data ?? []
  const refAssets = imageIds(task.inputs).flatMap((id, i) => {
    const a = allAssets.find((pic) => pic.id === id)
    return a
      ? [
          {
            url: a.url,
            role:
              task.inputs[BASE] === id ? '原图' : task.inputs[STYLE] === id ? '风格图' : '参考 ' + (i + 1),
          },
        ]
      : []
  })
  const single = task.status !== 'failed' && (current(task) ? count : items.length) === 1
  return (
    <article className={'history-group' + (single ? ' is-single' : '')} id={'record-' + task.id}>
      <header className="task-head">
        <h3>{titleForTask(task)}</h3>
        <span className="tag">{taskEngine(task)}</span>
        <small>
          {formatTime(task.created_at)}
          {!current(task) && (
            <>
              {' '}
              · <TaskTimer task={task} />
            </>
          )}
        </small>
        <span className="fill" />
        {prompt && (
          <IconButton label="复制提示词" onClick={() => void copy(prompt)}>
            <Copy size={15} />
          </IconButton>
        )}
        <button className="btn small" onClick={() => setDraft(STREAM, taskDraft(task), true)}>
          <RotateCcw size={14} />
          复用参数
        </button>
      </header>
      <div className="record-brief">
        {prompt && <p className="history-prompt">{prompt}</p>}
        <Params
          values={{
            画幅: task.inputs.aspect_ratio ?? inputs.aspect_ratio,
            申请规格: task.inputs.resolution || inputs.resolution || inputs.new_resolution,
            实际尺寸: items.length === 1 ? dimensions(items[0]) : undefined,
            张数: inputs.batch_size || task.inputs.batch_size,
            处理方式: inputs.mode,
          }}
        />
        <Refs items={refAssets} />
      </div>
      {task.candidate_count ? (
        <div className="select-result">
          <div>
            <strong>待选片 · {task.candidate_count} 张</strong>
            <p>本次只请求了 1 张，选片保存无需重新生成。</p>
          </div>
          <button className="btn dark" onClick={() => open({ kind: 'pick-result', task })}>
            选择成图
          </button>
        </div>
      ) : task.status === 'failed' ? (
        <Failure error={new Error(problem(task))} />
      ) : (
        <div className={'output-grid' + ((current(task) ? count : items.length) === 1 ? ' solo' : '')}>
          {current(task)
            ? Array.from({ length: count }, (_, i) => (
                <div
                  className="generating-tile"
                  key={i}
                  style={{ aspectRatio: ratioOf(inputs.aspect_ratio, 1.6) }}
                >
                  <Progress task={task} index={i} />
                </div>
              ))
            : items.map((asset) => <Output asset={asset} task={task} key={asset.id} />)}
        </div>
      )}
    </article>
  )
}
// When a designer is watching the queue, the in-place receipt is the
// announcement. Keep the global notification if the toolbar is offscreen.
export function watchingQueue() {
  const bar = document.querySelector('.history-filters[data-watching]')
  const viewport = bar?.closest('.browse')?.getBoundingClientRect()
  if (!bar || !viewport) return false
  const rect = bar.getBoundingClientRect()
  return rect.top >= viewport.top && rect.bottom <= viewport.bottom
}

function receiptText(task: Task) {
  if (task.candidate_count) return '待选片'
  if (task.status === 'failed') return '生成未完成'
  return '刚完成 ' + task.output_assets.length + ' 张'
}

function CompletionLinks({ tasks }: { tasks: Task[] }) {
  const [latest, ...others] = tasks
  const focus = (task: Task) => setSession({ focusTask: task.id })
  return (
    <div className="finished-strip" aria-live="polite" aria-atomic="true">
      {latest && (
        <button type="button" className="row receipt-main" onClick={() => focus(latest)}>
          <b>{receiptText(latest)}</b>
          <span className="ellipsis">{taskCaption(latest)}</span>
          <span>
            {latest.candidate_count ? '查看候选图' : latest.status === 'failed' ? '查看原因' : '查看结果'} →
          </span>
        </button>
      )}
      {!!others.length && (
        <Popup
          label={'另有 ' + others.length + ' 条任务结果'}
          trigger={'+' + others.length}
          className="more-receipts"
          panelClass="receipt-list"
          align="right"
        >
          {(hide) =>
            others.map((task) => (
              <button
                type="button"
                key={task.id}
                className="menu-item"
                onClick={() => {
                  hide()
                  focus(task)
                }}
              >
                <b>{receiptText(task)}</b>
                <span className="ellipsis">{taskCaption(task)}</span>
              </button>
            ))
          }
        </Popup>
      )}
    </div>
  )
}

export function History() {
  const tasks = useTasks(STREAM)
  const assets = useAssets(STREAM)
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [limit, setLimit] = useState(16)
  const lastActive = useRef<Set<string>>(new Set())
  const [finished, setFinished] = useState<Task[]>([])
  const focus = useSession((s) => s.focusTask)
  useEffect(() => {
    setFinished([])
  }, [filter, search])
  useEffect(() => {
    if (!tasks.data) return
    const fresh = tasks.data.filter((t) => lastActive.current.has(t.id) && !current(t))
    if (fresh.length) setFinished((old) => [...fresh, ...old].slice(0, 6))
    lastActive.current = new Set(tasks.data.filter(current).map((t) => t.id))
  }, [tasks.data])
  const reset = () => {
    setFilter('all')
    setSearch('')
  }
  useLayoutEffect(() => {
    if (!focus || !tasks.data) return
    const index = tasks.data.findIndex((t) => t.id === focus)
    if (index < 0) return
    // While watching the queue, only a single completion may be mounted.
    // Wait for the unfiltered list to commit before consuming the selection.
    if (filter !== 'all' || search || index >= limit) {
      reset()
      setLimit((n) => Math.max(index + 1, n))
      return
    }
    const row = document.getElementById('record-' + focus)
    if (!row) return
    if (index === 0) row.closest('.browse')?.scrollTo({ top: 0 })
    else row.scrollIntoView({ block: 'start', behavior: 'auto' })
    setSession({ focusTask: '' })
  }, [focus, tasks.data, filter, search, limit])
  const list = (tasks.data ?? []).filter(
    (t) =>
      (filter === 'all' ||
        (filter === 'adopted' && t.output_assets.some((a) => a.is_adopted)) ||
        (filter === 'busy' && current(t)) ||
        (filter === 'choices' && !!t.candidate_count) ||
        (filter === 'failed' && t.status === 'failed' && !t.candidate_count)) &&
      [t.inputs.prompt, titleForTask(t), taskEngine(t), t.model_id, t.id]
        .join(' ')
        .toLowerCase()
        .includes(search.toLowerCase()),
  )
  const hidden = finished.flatMap((done) => {
    const item = tasks.data?.find((t) => t.id === done.id)
    return item && !list.some((i) => i.id === item.id) ? [item] : []
  })
  const preview = filter === 'busy' && !list.length && !search.trim() ? hidden[0] : undefined
  return (
    <section className="history">
      <div className="history-head row">
        <IconButton label="返回风格模板" onClick={() => go('create')}>
          <ArrowLeft />
        </IconButton>
        <h2>创作记录</h2>
        <span className="fill" />
        <SearchBox value={search} set={setSearch} placeholder="搜索提示词、模型" />
        <IconButton label="刷新创作记录" onClick={() => void tasks.refetch()}>
          <RefreshCw size={16} />
        </IconButton>
      </div>
      <div className="history-filters" data-watching={filter === 'busy' || undefined}>
        <Segments
          className="history-tabs"
          label="记录筛选"
          value={filter}
          onChange={setFilter}
          options={[
            { value: 'all', label: '全部' },
            { value: 'adopted', label: '已采用' },
            { value: 'busy', label: '生成中' },
            ...(filter === 'choices' || tasks.data?.some((t) => t.candidate_count)
              ? [{ value: 'choices', label: '待选片' }]
              : []),
            { value: 'failed', label: '失败' },
          ]}
        />
        <CompletionLinks tasks={hidden} />
      </div>
      {tasks.error && <Failure error={tasks.error} retry={tasks.refetch} />}
      {tasks.error && !tasks.data ? null : tasks.isPending ? (
        <Pending />
      ) : preview ? (
        <Group task={preview} adopted={false} />
      ) : !list.length ? (
        <Empty
          icon={<HistoryIcon />}
          title={tasks.data?.length ? '没有匹配的记录' : '还没有创作记录'}
          detail={tasks.data?.length ? '试试其他筛选条件。' : '生成图像后，这里会保留成图和每次使用的参数。'}
        >
          {tasks.data?.length ? (
            <button type="button" className="btn" onClick={reset}>
              清除筛选
            </button>
          ) : (
            <button type="button" className="btn dark" onClick={() => go('create')}>
              开始创作
            </button>
          )}
        </Empty>
      ) : (
        list.slice(0, limit).map((t) => <Group key={t.id} task={t} adopted={filter === 'adopted'} />)
      )}
      {limit < list.length && (
        <button className="btn more" onClick={() => setLimit(limit + 16)}>
          加载更早记录
        </button>
      )}
      {filter === 'all' && !search && !!assets.data?.length && (
        <details className="recent-refs">
          <summary>素材与参考图</summary>
          <div className="picker-grid">
            {assets.data
              .filter((a) => a.kind === 'upload')
              .map((a) => (
                <button key={a.id} onClick={() => open({ kind: 'compare', asset: a })}>
                  <Picture url={a.url} alt="参考图" lazy />
                </button>
              ))}
          </div>
        </details>
      )}
    </section>
  )
}
