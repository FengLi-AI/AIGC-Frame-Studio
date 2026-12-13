import { useState } from 'react'
import {
  Check,
  ChevronRight,
  Ellipsis,
  FolderOpen,
  Image,
  LayoutGrid,
  List,
  PenLine,
  Plus,
  Trash2,
  ArrowUpFromLine,
  Layers3,
  ArrowUpRight,
} from 'lucide-react'
import type { Project, Asset } from '../types'
import { api, STREAM } from '../api'
import { importedOrigin } from './origin'
import {
  useProjects,
  useStatuses,
  useAssets,
  useTasks,
  mergeAssets,
  updateProject,
  refresh,
  cache,
} from '../core/cache'
import { formatTime, fileExtension } from '../core/util'
import { close, notify, open, go, snapshot, useSession, type Overlay } from '../core/session'
import {
  Dialog,
  Empty,
  Failure,
  Labeled,
  Pending,
  Picture,
  Popup,
  SearchBox,
  Segments,
  useJob,
} from '../ui/common'
import { documentFor, forget } from './document'
import { titleForTask } from '../studio/workflows'
import { showProject } from '../studio/actions'
import './projects.css'

export function ProjectEditor({ layer }: { layer: Extract<Overlay, { kind: 'new' }> }) {
  const { project } = layer
  const [name, setName] = useState(project?.name ?? '')
  const [description, setDescription] = useState(project?.description ?? '')
  const { busy, run } = useJob()
  const save = () =>
    run(async () => {
      const p = project
        ? await api.updateProject(project.id, { name: name.trim(), description: description.trim() })
        : await api.createProject(name.trim(), description.trim())
      updateProject(p)
      close(layer)
      if (layer.sendTo) layer.sendTo(p)
      else if (!project) showProject(p)
    })
  return (
    <Dialog title={project ? '编辑画布项目' : '新建画布项目'} busy={busy} onClose={() => close(layer)}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim()) void save()
        }}
      >
        <div className="dialog-content">
          <Labeled title="项目名称">
            <input
              autoFocus
              aria-label="项目名称"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="例如，城市美术馆春季特展"
              required
            />
          </Labeled>
          <Labeled title="项目简介" extra={<small>可选</small>}>
            <textarea
              rows={3}
              aria-label="项目简介"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              placeholder="补充用途、设计方向或交付要求"
            />
          </Labeled>
        </div>
        <div className="dialog-foot">
          <button type="button" className="btn" disabled={busy} onClick={() => close(layer)}>
            取消
          </button>
          <button className="btn dark" disabled={busy || !name.trim()}>
            {busy
              ? project
                ? '保存中…'
                : '创建中…'
              : project
                ? '保存修改'
                : layer.sendTo
                  ? '创建并导入'
                  : '创建画布'}
          </button>
        </div>
      </form>
    </Dialog>
  )
}
export function removeProject(project: Project) {
  open({
    kind: 'confirm',
    title: '删除画布项目',
    message: '将永久删除「' + project.name + '」的画布、任务和本地项目素材。已入库的副本将保留。',
    action: '永久删除',
    confirm: async () => {
      const doc = documentFor(project.id)
      await doc.flush()
      if (doc.dirty) throw new Error('画布还有未保存的更改，请先解决保存冲突。')
      await api.deleteProject(project.id)
      forget(project.id)
      cache.setQueryData<Project[]>(['projects'], (old) => old?.filter((p) => p.id !== project.id))
      for (const key of ['tasks', 'assets', 'statuses']) cache.removeQueries({ queryKey: [key, project.id] })
      if (snapshot().project === project.id) go('projects', { project: '' })
      refresh('projects')
      notify('项目已删除')
    },
  })
}
export function ProjectPicker({ layer }: { layer: Extract<Overlay, { kind: 'send' }> }) {
  const [q, setQ] = useState('')
  const projects = useProjects()
  const selected = useSession((s) => s.project)
  const { busy, run } = useJob()
  const [target, set] = useState('')
  const sourcePid =
    layer.asset?.project_id || layer.item?.source_project_id || (layer.item?.source_asset_id ? STREAM : '')
  const visible = sourcePid === STREAM || projects.data?.some((p) => p.id === sourcePid) ? sourcePid : ''
  const statuses = useStatuses(visible)
  const parent = useAssets(visible).data?.find((a) => a.id === layer.item?.source_asset_id)
  const src = layer.asset || parent
  const task = useTasks(visible).data?.find((t) => t.id === src?.source_task_id)
  const sourceTitle =
    layer.item?.preset_name ||
    layer.sourceNode?.title ||
    layer.item?.sub_category ||
    (task && titleForTask(task))
  const list = projects.data
    ?.filter((p) => p.name.toLowerCase().includes(q.trim().toLowerCase()))
    .sort(
      (a, b) =>
        Number(b.id === selected) - Number(a.id === selected) || b.updated_at.localeCompare(a.updated_at),
    )
  async function send(project: Project) {
    const pid = project.id
    set(pid)
    const doc = documentFor(pid)
    await doc.flush()
    await doc.load()
    const state = doc.get()
    if (state.phase !== 'saved') throw new Error(state.error || '请先打开目标画布检查保存状态。')
    let result: Asset | undefined
    const source =
      layer.asset?.project_id === pid
        ? layer.sourceNode
        : importedOrigin(src, layer.item, layer.sourceNode, task, statuses.data?.[src?.id || ''])
    if (layer.item) {
      const data = await api.import(layer.item.id, pid, 'import_canvas')
      result = data.asset
    } else if (layer.asset) {
      if (layer.asset.project_id === pid) result = layer.asset
      else {
        const file = await api.file(layer.asset.url)
        result = await api.upload(
          new File([file], layer.asset.id + '.' + fileExtension(file.type), { type: file.type }),
          pid,
        )
      }
    }
    if (!result) throw new Error('没有找到导入素材。')
    mergeAssets(pid, [result])
    const added = doc.insert([result], undefined, source?.origin_asset_id, sourceTitle || '导入素材', source)
    await doc.flush()
    refresh('projects', 'assets', 'gallery')
    if (snapshot().page !== 'canvas' || snapshot().project !== pid) doc.focusOnOpen(added.map((n) => n.id))
    showProject(project)
    if (doc.dirty) notify('素材已复制到项目，画布位置暂未保存。', true)
    else
      notify('已导入「' + project.name + '」', false, {
        label: '定位',
        run: () => {
          showProject(project)
          const found = doc.get().nodes.filter((n) => added.some((a) => a.id === n.id))
          if (found.length) {
            doc.select(found.map((n) => n.id))
            doc.focus(found)
          }
        },
      })
  }
  return (
    <Dialog title="导入画布" onClose={() => close(layer)} busy={busy} className="send-dialog">
      <div className="dialog-content">
        <div className="row send-source">
          <Picture url={(layer.item || layer.asset)!.url} />
          <div>
            <strong className="ellipsis">{sourceTitle || '选择目标画布'}</strong>
            <small>放在画布视野中心附近的空位，保留原图。</small>
          </div>
        </div>
        <SearchBox value={q} set={setQ} placeholder="搜索画布项目" />
        <button
          type="button"
          className="btn"
          disabled={busy}
          onClick={() =>
            open({
              kind: 'new',
              sendTo: (p) => {
                setQ('')
                void run(() => send(p))
              },
            })
          }
        >
          <Plus />
          新建画布项目
        </button>
        {projects.error ? (
          <Failure error={projects.error} retry={projects.refetch} />
        ) : projects.isPending ? (
          <Pending />
        ) : !list?.length ? (
          <p>{projects.data?.length ? '没有找到匹配的项目。' : '先创建一个画布项目。'}</p>
        ) : (
          <div>
            {list.map((p) => (
              <button
                type="button"
                key={p.id}
                className="menu-item"
                disabled={busy}
                onClick={() => void run(() => send(p))}
              >
                {p.cover_url ? <Picture url={p.cover_url} /> : <FolderOpen />}
                <span>
                  {p.name}
                  <small>
                    {p.id === selected ? '当前画布 · ' : ''}
                    {p.image_count} 张素材 · {formatTime(p.updated_at)}
                  </small>
                </span>
                {busy && p.id === target ? '导入中…' : <ChevronRight />}
              </button>
            ))}
          </div>
        )}
      </div>
      <footer className="dialog-foot">
        <button className="btn" type="button" disabled={busy} onClick={() => close(layer)}>
          取消
        </button>
      </footer>
    </Dialog>
  )
}
export function ProjectMenu({ project: p }: { project: Project }) {
  return (
    <Popup label={'管理项目 ' + p.name} className="icon-button" align="right" trigger={<Ellipsis />}>
      {(hide) => (
        <>
          <button
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'new', project: p })
            }}
          >
            <PenLine />
            编辑项目
          </button>
          {p.cover_asset_id && (
            <button
              className="menu-item"
              onClick={() => {
                hide()
                api
                  .updateProject(p.id, { cover_asset_id: null })
                  .then(updateProject)
                  .catch((e) => notify(e.message, true))
              }}
            >
              <Image />
              恢复自动封面
            </button>
          )}
          <button
            className="menu-item error"
            onClick={() => {
              hide()
              removeProject(p)
            }}
          >
            <Trash2 />
            删除项目
          </button>
        </>
      )}
    </Popup>
  )
}
export function ProjectSwitcher({ project }: { project: Project }) {
  const items = useProjects()
  return (
    <Popup
      className="project-switch"
      panelClass="project-switch-menu"
      trigger={
        <>
          <span className="ellipsis">{project.name}</span>
          <ChevronRight size={13} />
        </>
      }
      label="切换画布项目"
    >
      {(hide) => (
        <>
          <button
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'new' })
            }}
          >
            <Plus />
            新建画布项目
          </button>
          <div className="menu-rule" />
          {items.data?.map((p) => (
            <button
              className="menu-item"
              key={p.id}
              onClick={() => {
                hide()
                showProject(p)
              }}
            >
              {p.cover_url ? <Picture url={p.cover_url} /> : <FolderOpen />}
              <span className="ellipsis">{p.name}</span>
              {p.id === project.id && <Check />}
            </button>
          ))}
        </>
      )}
    </Popup>
  )
}
export default function Projects() {
  const projects = useProjects()
  const [search, setSearch] = useState('')
  const [mode, setMode] = useState('grid')
  const [sort, setSort] = useState('latest')
  const selected = useSession((s) => s.project)
  const list = (projects.data ?? [])
    .filter((p) => (p.name + p.description).toLowerCase().includes(search.toLowerCase()))
    .sort((a, b) =>
      sort === 'latest' ? b.updated_at.localeCompare(a.updated_at) : a.name.localeCompare(b.name, 'zh-CN'),
    )
  return (
    <main className="workspace scroll">
      <div className="page-wrap">
        <header className="workspace-heading">
          <div>
            <h1>画布项目</h1>
            <p>每个项目单独保存图层、素材与生成记录。</p>
          </div>
          <button className="btn dark" onClick={() => open({ kind: 'new' })}>
            <Plus />
            新建画布
          </button>
        </header>
        <div className="project-toolbar">
          <SearchBox value={search} set={setSearch} placeholder="搜索项目名称或简介" />
          <span className="fill" />
          <button className="text-action" onClick={() => setSort(sort === 'latest' ? 'name' : 'latest')}>
            {sort === 'latest' ? '最近更新' : '按名称'}
            <ArrowUpFromLine size={14} />
          </button>
          <Segments
            value={mode}
            onChange={setMode}
            label="项目视图"
            options={[
              { value: 'grid', label: '网格', icon: <LayoutGrid /> },
              { value: 'list', label: '列表', icon: <List /> },
            ]}
          />
        </div>
        {projects.isPending ? (
          <Pending />
        ) : projects.error ? (
          <Failure error={projects.error} retry={projects.refetch} />
        ) : !list.length ? (
          search ? (
            <Empty title="没有匹配的画布项目" icon={<FolderOpen />}>
              <button className="text-action" onClick={() => setSearch('')}>
                清除搜索
              </button>
            </Empty>
          ) : (
            <div className="empty-project">
              <div className="empty-folio">
                {['wood_booth', 'white_model', 'tool_white_model'].map((id) => (
                  <img key={id} src={'/templates/' + id + '.jpg'} alt="" />
                ))}
              </div>
              <h2>从第一张图开始</h2>
              <p>并排推敲方案，拖入参考图，或在空白画布上直接生成。</p>
              <button className="btn primary" onClick={() => open({ kind: 'new' })}>
                创建第一个画布
                <ArrowUpRight />
              </button>
            </div>
          )
        ) : (
          <div className={'projects ' + mode}>
            {list.map((p) => (
              <article key={p.id}>
                <button className="project-open" onClick={() => showProject(p)} title={p.name}>
                  <figure className="project-cover">
                    {p.cover_url ? <Picture url={p.cover_url} alt="" lazy /> : <Layers3 />}
                    {p.id === selected && <span>上次打开</span>}
                  </figure>
                  <div className="project-name">
                    <h3 className="ellipsis">{p.name}</h3>
                    {p.description && <p className="ellipsis">{p.description}</p>}
                  </div>
                  <small>
                    {p.image_count} 张素材　·　{formatTime(p.updated_at)}
                  </small>
                </button>
                <ProjectMenu project={p} />
              </article>
            ))}
          </div>
        )}
      </div>
    </main>
  )
}
