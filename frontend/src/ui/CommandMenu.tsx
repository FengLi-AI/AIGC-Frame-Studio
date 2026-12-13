import { Fragment, useEffect, useRef, useState } from 'react'
import { STREAM } from '../api'
import { useProjects, useTemplates } from '../core/cache'
import { allowedSettings, settingNames } from '../core/routes'
import { close, go, loadDraft, protectSettings, open, setDraft, useSession } from '../core/session'
import { FREE, workflowName, workflowCover } from '../studio/workflows'
import { formatTime } from '../core/util'
import { ArrowUpRight, FolderOpen, Settings2, PenLine } from 'lucide-react'
import { Dialog, SearchBox, Picture } from './common'

export function CommandMenu() {
  const [q, set] = useState('')
  const [cursor, move] = useState(0)
  const list = useRef<HTMLDivElement>(null)
  const role = useSession((s) => s.role)
  const projects = useProjects(),
    templates = useTemplates()
  const workspace = (id: string) =>
    protectSettings(() => {
      go('create', {}, true)
      setDraft(STREAM, loadDraft(STREAM, id), true)
    })
  const actions = [
    { name: '自由创作', run: () => workspace(FREE) },
    { name: '创作记录', run: () => go('history') },
    {
      name: '新建画布',
      run: () => {
        close()
        open({ kind: 'new' })
      },
    },
    { name: '团队资产库', run: () => go('vault') },
    ...(role !== 'member' ? [{ name: '入库审批', run: () => go('review') }] : []),
    { name: '画布项目', run: () => go('projects') },
    {
      name: '我的申请',
      run: () => {
        close()
        open({ kind: 'my-submissions' })
      },
    },
    {
      name: '本机需求草稿',
      run: () => {
        close()
        open({ kind: 'suggest' })
      },
    },
    {
      name: '快捷键与帮助',
      run: () => {
        close()
        open({ kind: 'help' })
      },
    },
  ]
  type Option = { name: string; group: string; image?: string | null; note?: string; run: () => void }
  const catalog: Option[] = [
    ...[...(projects.data || [])]
      .sort((a, b) => b.updated_at.localeCompare(a.updated_at))
      .map((p) => ({
        group: '项目',
        name: p.name,
        image: p.cover_url,
        note: formatTime(p.updated_at),
        run: () => go('canvas', { project: p.id }),
      })),
    ...actions.map((action) => ({ ...action, group: '操作' })),
    ...(templates.data?.map((t) => ({
      name: workflowName(t.id, [t]),
      group: '工作流',
      image: workflowCover(t),
      run: () => workspace(t.id),
    })) ?? []),
    ...allowedSettings(role).map((key) => ({
      name: settingNames[key],
      group: '设置',
      run: () => go('settings', { settings: key }),
    })),
  ]
  const options = catalog
    .filter((o) => (o.group + ' ' + o.name).toLowerCase().includes(q.trim().toLowerCase()))
    .filter((o, i) => !!q.trim() || o.group !== '项目' || i < 4)
  const active = Math.min(cursor, options.length - 1)
  useEffect(() => {
    list.current?.querySelector('#command-' + active)?.scrollIntoView({ block: 'nearest' })
  }, [active, q])
  return (
    <Dialog
      title="快速查找"
      onClose={() => close()}
      className="command-dialog"
      tools={<small>↑ ↓ 选择　↵ 打开</small>}
    >
      <div
        className="dialog-content"
        onKeyDown={(e) => {
          if (!options.length || e.nativeEvent.isComposing) return
          if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
            e.preventDefault()
            move((active + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length)
          } else if (e.key === 'Enter' && (e.target as Element).tagName === 'INPUT') {
            e.preventDefault()
            options[active]?.run()
          }
        }}
      >
        <SearchBox
          value={q}
          set={(v) => {
            set(v)
            move(0)
          }}
          placeholder="查找项目、工作流与操作"
          autoFocus
          suggestions={{ id: 'commands', active: active >= 0 ? 'command-' + active : undefined }}
        />
        <div className="command-list scroll" id="commands" role="listbox" aria-label="查找结果" ref={list}>
          {options.map((o, i) => (
            <Fragment key={o.group + o.name + i}>
              {options[i - 1]?.group !== o.group && (
                <div className="menu-label" role="presentation">
                  {o.group === '项目' && !q ? '最近项目' : o.group}
                </div>
              )}
              <button
                role="option"
                tabIndex={-1}
                aria-selected={i === active}
                type="button"
                className="menu-item"
                id={'command-' + i}
                key={i}
                onClick={o.run}
                onMouseMove={() => move(i)}
              >
                {o.image ? (
                  <Picture url={o.image} />
                ) : o.group === '项目' ? (
                  <FolderOpen />
                ) : o.group === '设置' ? (
                  <Settings2 />
                ) : o.group === '工作流' ? (
                  <PenLine />
                ) : (
                  <ArrowUpRight />
                )}
                <span className="ellipsis">{o.name}</span>
                {o.note && <small>{o.note}</small>}
                {i === active && <kbd>↵</kbd>}
              </button>
            </Fragment>
          ))}
        </div>
        {!options.length && <p>没有找到匹配的项目或操作</p>}
      </div>
    </Dialog>
  )
}
