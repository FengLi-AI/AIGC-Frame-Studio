import type { UserRole } from '../types.ts'
import type { Page, SettingsPage } from './session.ts'

export type Route = { page: Page; project?: string; settings?: SettingsPage }
const pages: Page[] = ['create', 'history', 'projects', 'vault', 'review', 'settings', 'canvas']
export const settingNames: Record<SettingsPage, string> = {
  appearance: '身份与外观',
  cli: '本机 CLI',
  workflow: '工作流绑定',
  hub: 'RunningHub 与服务',
  model: '商业生图模型',
  llm: '通用大模型',
  agent: '设计助手',
  optimizer: '提示词优化师',
}
const settings = Object.keys(settingNames) as SettingsPage[]
export const allowedSettings = (role: UserRole) =>
  settings.filter(
    (key) =>
      role === 'admin' ||
      key === 'cli' ||
      key === 'appearance' ||
      (key === 'workflow' && role === 'director'),
  )
export function authorize(route: Route, role: UserRole): Route {
  const { page, settings: key, project } = route
  if (page === 'review' && role === 'member') return { page: 'vault' }
  if (page === 'canvas') return project ? { page, project } : { page: 'projects' }
  if (page === 'settings') {
    const granted = key && allowedSettings(role).includes(key)
    return { page, settings: granted ? key : 'cli' }
  }
  return { page }
}
export function parseRoute(hash: string, role: UserRole): Route {
  const [raw, segment] = hash.replace(/^#\/?/, '').split('/')
  const page = pages.find((p) => p === raw) || 'create'
  let project = ''
  try {
    project = decodeURIComponent(segment || '')
  } catch {
    /* Ignore malformed bookmarks. */
  }
  return authorize({ page, project, settings: settings.find((s) => s === segment) }, role)
}
export function urlFor(route: Route) {
  if (route.page === 'create') return ''
  const key = route.page === 'canvas' ? route.project : route.page === 'settings' ? route.settings : ''
  return '#/' + route.page + (key ? '/' + encodeURIComponent(key) : '')
}
