import {
  Monitor,
  Moon,
  Sun,
  Sunrise,
  Cpu,
  Image,
  MonitorCog,
  PenLine,
  ScanText,
  MessagesSquare,
  SlidersHorizontal,
  Workflow,
  Cable,
  ArrowLeft,
  Info,
} from 'lucide-react'
import { PRODUCT_NAME } from '../core/brand'
import { useSession, themes, roles, setTheme, open, go, type SettingsPage, type Theme } from '../core/session'
import { allowedSettings, settingNames } from '../core/routes'
import { useHealth } from '../core/cache'
import CLI from './CLI'
import Models from './Models'
import Hub from './Hub'
import { Language, Optimizer } from './Language'
import AgentSettings from './AgentSettings'
import Bindings from './Bindings'
import './settings.css'

const appearances = { light: Sun, dark: Moon, system: Monitor, sun: Sunrise }
function Appearance() {
  const theme = useSession((s) => s.theme),
    name = useSession((s) => s.name),
    role = useSession((s) => s.role)
  return (
    <div className="setting-stack">
      <div className="setting-block">
        <div className="setting-line">
          <span className="avatar">{name.slice(-1)}</span>
          <div>
            <strong>{name}</strong>
            <p>
              {roles[role].department} · {roles[role].label}
            </p>
          </div>
          <button className="btn small" onClick={() => open({ kind: 'profile' })}>
            <PenLine />
            编辑署名
          </button>
        </div>
        <p>此处切换的身份用于本机角色体验和作品署名。画布、任务与模型配置由本机用户共用。</p>
      </div>
      <div className="setting-block">
        <h3>界面外观</h3>
        <div className="theme-choices">
          {(Object.keys(themes) as Theme[]).map((t) => {
            const Icon = appearances[t]
            return (
              <button key={t} data-look={t} aria-pressed={theme === t} onClick={() => setTheme(t)}>
                <div>
                  <span />
                  <span />
                  <span />
                </div>
                <span className="row">
                  <Icon size={16} />
                  {themes[t]}
                </span>
              </button>
            )
          })}
        </div>
        <p>定时切换使用本机时间。每天 06:30 使用浅色，18:30 使用深色。</p>
      </div>
      <div className="setting-block">
        <div className="setting-line">
          <div>
            <strong>操作帮助</strong>
            <p>画布手势、键盘快捷键与创作操作。</p>
          </div>
          <button className="btn small" onClick={() => open({ kind: 'help' })}>
            查看快捷键
          </button>
        </div>
      </div>
    </div>
  )
}
const pages: Record<SettingsPage, { icon: typeof Cpu; title: string; intro: string; render: typeof CLI }> = {
  appearance: {
    icon: SlidersHorizontal,
    title: '身份与外观',
    intro: '设置作品署名和这台设备的显示方式。',
    render: Appearance,
  },
  cli: {
    icon: MonitorCog,
    title: '本机生图渠道',
    intro: '重新检测只检查工具与登录状态。到创作台提交真实生成时才会消耗额度。',
    render: CLI,
  },
  workflow: {
    icon: Workflow,
    title: '工作流绑定',
    intro: '为每种设计任务指定执行渠道。保存后，创作台与画布都会读取最新的表单。',
    render: Bindings,
  },
  hub: {
    icon: Cable,
    title: 'RunningHub 与服务',
    intro: '管理全局生图模式、RunningHub 账户和团队资产库的连接。',
    render: Hub,
  },
  model: {
    icon: Image,
    title: '商业生图模型',
    intro: '配置模型协议和接口。关闭的渠道不参与自动选择，已绑定的工作流请单独检查。',
    render: Models,
  },
  llm: {
    icon: Cpu,
    title: '通用大模型',
    intro: '用于提示词优化和作品分类。视觉能力取决于接入的模型。',
    render: Language,
  },
  agent: {
    icon: MessagesSquare,
    title: '画布设计助手',
    intro: '连接已发布的 Dify Chatflow。每个画布项目保留独立对话。',
    render: AgentSettings,
  },
  optimizer: {
    icon: ScanText,
    title: '提示词优化师',
    intro: '设定团队共用的优化指令，保存前可以先试写一条。',
    render: Optimizer,
  },
}
export default function Settings() {
  const role = useSession((s) => s.role),
    tab = useSession((s) => s.settings)
  const health = useHealth()
  const visible = allowedSettings(role)
  const current = visible.includes(tab) ? tab : 'cli'
  const page = pages[current],
    Panel = page.render
  return (
    <main className="settings">
      <aside className="settings-nav scroll">
        <div className="row">
          <button className="icon-button" aria-label="返回创作台" onClick={() => go('create')}>
            <ArrowLeft />
          </button>
          <h1>设置</h1>
        </div>
        <nav aria-label="设置分类">
          {visible.map((t) => {
            const { icon: Icon } = pages[t]
            return (
              <button
                key={t}
                aria-current={current === t ? 'page' : undefined}
                onClick={() => go('settings', { settings: t })}
              >
                <Icon size={17} />
                {settingNames[t]}
              </button>
            )
          })}
        </nav>
        <div className="settings-stamp">
          <span className="row">
            <Info size={14} />
            {roles[role].label}
          </span>
          <small>
            {PRODUCT_NAME} · {health.data ? 'v' + health.data.version : '服务未连接'}
          </small>
        </div>
      </aside>
      <div className="settings-view scroll" key={role + current}>
        <div className="settings-content">
          <header>
            <h2>{page.title}</h2>
            <p>{page.intro}</p>
          </header>
          <Panel />
        </div>
      </div>
    </main>
  )
}
