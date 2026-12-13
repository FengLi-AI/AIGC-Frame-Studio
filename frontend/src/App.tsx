import { useLayoutEffect, useEffect, useRef, lazy, Suspense } from 'react'
import {
  ChevronDown,
  Clock3,
  Command,
  Layers3,
  Logs,
  Monitor,
  Moon,
  PenTool,
  Search,
  Settings2,
  Sun,
  Sunrise,
  SquareDashedMousePointer,
  HelpCircle,
  MessageCircle,
  UserRound,
  FilePlus2,
  PencilRuler,
  Check,
} from 'lucide-react'
import { PRODUCT_NAME } from './core/brand'
import { taskCaption, taskEngine } from './studio/taskStatus'
import { STREAM } from './api'
import { useHealth, useTaskMonitor, usePending, refresh } from './core/cache'
import {
  go,
  notify,
  useSession,
  snapshot,
  setSession,
  open,
  observeRoutes,
  setTheme,
  switchActor,
  themes,
  roles,
  type Page,
  type Theme,
} from './core/session'
import { current, isTyping } from './core/util'
import { Pending, IconButton, Notices, Popup, Failure } from './ui/common'
import OverlayHost from './ui/OverlayHost'
import Composer from './studio/Composer'
import { Explore } from './studio/Explore'
import { History, watchingQueue } from './studio/History'

import Projects from './canvas/Projects'
const Canvas = lazy(() => import('./canvas/Canvas'))
const Settings = lazy(() => import('./settings/Settings'))
const Gallery = lazy(() => import('./vault/Gallery'))
const Review = lazy(() => import('./vault/Review'))
const icons = { light: Sun, dark: Moon, system: Monitor, sun: Sunrise }
function Appearance() {
  const pref = useSession((s) => s.theme)
  useLayoutEffect(() => {
    const system = window.matchMedia('(prefers-color-scheme: dark)')
    const apply = () => {
      const time = new Date(),
        mins = time.getHours() * 60 + time.getMinutes()
      const dark =
        pref === 'system' ? system.matches : pref === 'sun' ? mins < 390 || mins >= 1110 : pref === 'dark'
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      document.documentElement.style.colorScheme = dark ? 'dark' : 'light'
    }
    apply()
    system.addEventListener('change', apply)
    const timer = pref === 'sun' ? setInterval(apply, 30000) : undefined
    return () => {
      system.removeEventListener('change', apply)
      clearInterval(timer)
    }
  }, [pref])
  return null
}
function Account() {
  const role = useSession((s) => s.role),
    name = useSession((s) => s.name),
    theme = useSession((s) => s.theme)
  return (
    <Popup
      label="个人与角色"
      className="profile"
      align="right"
      panelClass="profile-menu"
      trigger={
        <>
          <span className="avatar">{name.slice(-1)}</span>
          <span className="profile-name">{name}</span>
          <ChevronDown size={14} />
        </>
      }
    >
      {(hide) => (
        <>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'profile' })
            }}
          >
            <UserRound />
            <span>
              {name}
              <small>
                {roles[role].label} · {roles[role].department}
              </small>
            </span>
            <PenTool />
          </button>
          <div className="menu-label">本机角色体验 · 共用项目与任务</div>
          {(Object.keys(roles) as (typeof role)[]).map((r) => (
            <button
              type="button"
              className="menu-item"
              key={r}
              aria-pressed={role === r}
              onClick={() => {
                hide()
                switchActor(r)
              }}
            >
              <span>{roles[r].label}</span>
              {role === r && <Check size={14} />}
            </button>
          ))}
          <div className="menu-label">外观</div>
          <div className="themes">
            {(Object.keys(themes) as Theme[]).map((t) => {
              const Icon = icons[t]
              return (
                <IconButton
                  key={t}
                  label={t === 'sun' ? '定时切换 · 06:30 浅色 / 18:30 深色' : themes[t]}
                  aria-pressed={theme === t}
                  onClick={() => setTheme(t)}
                >
                  <Icon />
                </IconButton>
              )
            })}
          </div>
          <div className="menu-rule" />
          <button
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'my-submissions' })
            }}
          >
            <Logs />
            我的申请
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'suggest' })
            }}
          >
            <FilePlus2 />
            本机需求草稿
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'feedback' })
            }}
          >
            <MessageCircle />
            使用反馈
          </button>
          <button
            type="button"
            className="menu-item"
            onClick={() => {
              hide()
              open({ kind: 'help' })
            }}
          >
            <HelpCircle />
            快捷键与帮助<kbd>?</kbd>
          </button>
        </>
      )}
    </Popup>
  )
}
function Header() {
  const role = useSession((s) => s.role),
    name = useSession((s) => s.name),
    page = useSession((s) => s.page)
  const pending = usePending({ role, name })
  const { data: tasks } = useTaskMonitor(STREAM)
  const running = useRef<Set<string>>(new Set())
  useEffect(() => {
    if (!tasks) return
    for (const t of tasks) {
      if (!running.current.has(t.id) || current(t)) continue
      if (page === 'history' && watchingQueue()) continue
      const failed = t.status === 'failed'
      if (t.candidate_count) {
        notify(taskEngine(t) + ' · ' + t.candidate_count + ' 张待选片', false, {
          label: '选择成图',
          choiceFor: t.id,
          run: () => open({ kind: 'pick-result', task: t }),
        })
        continue
      }
      notify(
        taskEngine(t) +
          ' · 「' +
          taskCaption(t) +
          '」' +
          (failed ? '生成未完成' : '已完成 ' + t.output_assets.length + ' 张'),
        failed,
        {
          label: failed ? '查看原因' : '看结果',
          run: () => {
            go('history')
            setSession({ focusTask: t.id })
          },
        },
      )
    }
    running.current = new Set(tasks.filter(current).map((t) => t.id))
  }, [tasks, page])
  const active = tasks?.filter(current).length ?? 0
  const nav: [Page, string, typeof Layers3][] = [
    ['create', '创作台', PencilRuler],
    ['projects', '画布项目', SquareDashedMousePointer],
    ['vault', '资产库', Layers3],
  ]
  if (role !== 'member') nav.push(['review', '审批', Logs])
  return (
    <header className="mast">
      <button type="button" className="brand" aria-label={`${PRODUCT_NAME} 创作台`} onClick={() => go('create')}>
        <img src="/hub/mark.svg" alt="" />
        <b>{PRODUCT_NAME}</b>
      </button>
      <nav aria-label="主导航">
        {nav.map(([key, label, Icon]) => (
          <button
            key={key}
            type="button"
            aria-label={label}
            aria-current={
              page === key ||
              (key === 'create' && page === 'history') ||
              (key === 'projects' && page === 'canvas')
                ? 'page'
                : undefined
            }
            onClick={() => go(key)}
          >
            <Icon size={17} />
            <span>{label}</span>
            {key === 'review' && !!pending.data && <sup>{pending.data}</sup>}
          </button>
        ))}
      </nav>
      <div className="mast-right">
        <button
          type="button"
          className="command-trigger"
          aria-label="快速查找"
          title="快速查找"
          onClick={() => open({ kind: 'search' })}
        >
          <Search size={16} />
          <kbd>
            <Command size={11} />K
          </kbd>
        </button>
        <button
          type="button"
          title="创作记录"
          className="history-link"
          aria-pressed={page === 'history'}
          onClick={() => go(page === 'history' ? 'create' : 'history')}
        >
          <Clock3 size={17} />
          <span>创作记录</span>
          {active > 0 && <sup>{active}</sup>}
        </button>
        <IconButton label="设置" aria-pressed={page === 'settings'} onClick={() => go('settings')}>
          <Settings2 size={18} />
        </IconButton>
        <span className="v-divider" />
        <Account />
      </div>
    </header>
  )
}
function Studio() {
  const history = useSession((s) => s.page === 'history')
  return (
    <main className={'studio ' + (history ? 'record-page' : 'create-page')}>
      {history ? (
        <>
          <div className="browse scroll">
            <History />
          </div>
          <Composer />
        </>
      ) : (
        <div className="browse scroll create-scroll">
          <div className="work-sheet">
            <Composer />
            <Explore />
          </div>
        </div>
      )}
    </main>
  )
}
export default function App() {
  const page = useSession((s) => s.page),
    role = useSession((s) => s.role)
  const health = useHealth()
  useEffect(observeRoutes, [])
  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (event.isComposing || document.querySelector('dialog[open]')) return
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault()
        open({ kind: 'search' })
      } else if (!isTyping(event.target) && event.key === '?') {
        event.preventDefault()
        open({ kind: 'help' })
      } else if (event.key === 'Escape' && snapshot().mobileEditor) setSession({ mobileEditor: false })
    }
    window.addEventListener('keydown', keydown)
    return () => window.removeEventListener('keydown', keydown)
  }, [])
  useEffect(() => {
    const names = {
      create: '创作台',
      history: '创作记录',
      vault: '团队资产库',
      review: '入库审批',
      settings: '设置',
      projects: '画布项目',
      canvas: '画布',
    }
    document.title = `${names[page]} · ${PRODUCT_NAME}`
  }, [page])
  return (
    <div className={'app page-' + page}>
      <Appearance />
      <Header />
      {health.error && (
        <Failure
          error={health.error}
          retry={() =>
            refresh(
              'health',
              'projects',
              'models',
              'templates',
              'assets',
              'settings',
              'tasks',
              'queue',
              'gallery',
              'presets',
            )
          }
        />
      )}
      <Suspense fallback={<Pending />}>
        {(page === 'create' || page === 'history') && <Studio />}
        {page === 'projects' && <Projects />}
        {page === 'canvas' && <Canvas />}
        {page === 'vault' && <Gallery />}
        {page === 'settings' && <Settings />}
        {page === 'review' && role !== 'member' && <Review />}
      </Suspense>
      <Notices />
      <OverlayHost />
    </div>
  )
}
