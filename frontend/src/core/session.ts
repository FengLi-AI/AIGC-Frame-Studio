import { useEffect } from 'react'
import { create } from 'zustand'
import { draftKey, recentDraft, readBook, saveBook, stash } from '../studio/drafts.ts'
import { identify, STREAM } from '../api.ts'
import type { CanvasNode, Asset, Task, Project, UserRole, VaultItem, Template } from '../types.ts'
import { cache, refresh } from './cache.ts'
import { uid, write, read, errorMessage } from './util.ts'
import { blank, type Draft } from '../studio/form.ts'
import { authorize, parseRoute, urlFor, type Route } from './routes.ts'

export const roles = {
  member: { name: '张伟', label: '普通同事', department: '展陈设计组' },
  director: { name: '林晨', label: '设计总监', department: '展陈设计中心' },
  admin: { name: '陈明', label: '系统管理员', department: '平台运维与研发' },
}
export const themes = { light: '浅色', dark: '深色', system: '跟随系统', sun: '定时切换' }
export type Theme = keyof typeof themes
export type Page = 'create' | 'history' | 'projects' | 'canvas' | 'vault' | 'review' | 'settings'
export type SettingsPage = 'cli' | 'model' | 'hub' | 'workflow' | 'llm' | 'optimizer' | 'appearance' | 'agent'
export type Overlay =
  | {
      kind: 'compare'
      asset: Asset
      before?: Asset
      origin?: Asset
      originId?: string
      sourceNode?: CanvasNode
    }
  | { kind: 'pick-result'; task: Task }
  | { kind: 'my-submissions' }
  | { kind: 'reference'; item: VaultItem }
  | { kind: 'library'; id: string }
  | { kind: 'publish'; assetId: string; url: string; title?: string }
  | { kind: 'new'; project?: Project; sendTo?: (p: Project) => void }
  | { kind: 'send'; asset?: Asset; item?: VaultItem; sourceNode?: CanvasNode }
  | { kind: 'help' | 'search' | 'feedback' | 'suggest' | 'profile' }
  | { kind: 'preview'; url: string; title: string; restricted?: boolean }
  | {
      kind: 'mask'
      asset: Asset
      mask?: Asset
      guidance?: string
      onText?: () => void
      layerKey?: string
      onSave: (a: Asset) => void
    }
  | { kind: 'confirm'; title: string; message: string; action: string; confirm: () => void | Promise<void> }
type Toast = {
  id: string
  message: string
  error: boolean
  action?: { label: string; run: () => void; choiceFor?: string }
}
type Session = {
  role: UserRole
  name: string
  theme: Theme
  page: Page
  project: string
  settings: SettingsPage
  overlays: Overlay[]
  notices: Toast[]
  mobileEditor: boolean
  drafts: Record<string, Draft>
  preserved: Record<string, Draft>
  previous: Record<string, Draft>
  focusRequest: number
  draftStorageError: boolean
  focusTask: string
  favorites: string[]
}
export const getRaw = (key: string) => {
  try {
    return localStorage.getItem(key) || ''
  } catch {
    return ''
  }
}
const putRaw = (key: string, value: string) => {
  try {
    localStorage.setItem(key, value)
  } catch {
    /* The session still works in memory. */
  }
}
const role = Object.prototype.hasOwnProperty.call(roles, getRaw('astra.role'))
  ? (getRaw('astra.role') as UserRole)
  : 'admin'
const name = getRaw('astra.name.' + role) || roles[role].name
const initialRoute = parseRoute(typeof location === 'undefined' ? '' : location.hash, role)
identify({ name, role })
export const useSession = create<Session>(() => ({
  name,
  role,
  theme: Object.prototype.hasOwnProperty.call(themes, getRaw('adc_theme_pref'))
    ? (getRaw('adc_theme_pref') as Theme)
    : 'light',
  project: getRaw('adc_current_project_id'),
  settings: 'cli',
  ...initialRoute,
  overlays: [],
  notices: [],
  mobileEditor: false,
  ...readBook(role + '.' + name),
  focusRequest: 0,
  draftStorageError: false,
  focusTask: '',
  favorites: read<string[]>('astra.favorites.' + name, []),
}))
export const snapshot = useSession.getState
export const setSession = useSession.setState
// Keep unsaved credentials only in the owning form. Never persist secrets.
const forms = new Set<symbol>()
export function useUnsavedSettings(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return
    const token = Symbol()
    forms.add(token)
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => {
      forms.delete(token)
      window.removeEventListener('beforeunload', warn)
    }
  }, [dirty])
}
export function protectSettings(proceed: () => void) {
  if (!forms.size) {
    proceed()
    return
  }
  open({
    kind: 'confirm',
    title: '设置还没有保存',
    message: '离开会丢失刚才的修改。取消后可以继续编辑或先保存。',
    action: '放弃修改并离开',
    confirm: proceed,
  })
}
export function switchActor(role: UserRole, newName?: string, forced = false) {
  if (!forced && forms.size) {
    protectSettings(() => switchActor(role, newName, true))
    return
  }
  const name = newName?.trim() || getRaw('astra.name.' + role) || roles[role].name
  identify({ name, role })
  putRaw('astra.role', role)
  putRaw('astra.name.' + role, name)
  cache.removeQueries({ queryKey: ['queue'] })
  cache.removeQueries({ queryKey: ['statuses'] })
  cache.removeQueries({ queryKey: ['my-submissions'] })
  const { page, project } = snapshot()
  const route = authorize({ page, project, settings: 'cli' }, role)
  setUrl(route, true)
  setSession({
    role,
    name,
    settings: 'cli',
    ...readBook(role + '.' + name),
    mobileEditor: false,
    draftStorageError: false,
    focusTask: '',
    notices: [],
    overlays: [],
    favorites: read<string[]>('astra.favorites.' + name, []),
    ...route,
  })
  refresh('statuses', 'gallery', 'presets')
}
export function setTheme(theme: Theme) {
  putRaw('adc_theme_pref', theme)
  setSession({ theme })
}
function setUrl(route: Route, replace = false) {
  if (typeof location === 'undefined' || location.hash === urlFor(route)) return
  const href = location.pathname + location.search + urlFor(route)
  if (replace) window.history.replaceState(null, '', href)
  else window.history.pushState(null, '', href)
}
function visit(route: Route, replace = false) {
  setUrl(route, replace)
  if (route.project) putRaw('adc_current_project_id', route.project)
  setSession({ ...route, overlays: [], mobileEditor: false })
}
export function go(page: Page, options: { project?: string; settings?: SettingsPage } = {}, forced = false) {
  const state = snapshot()
  if (
    !forced &&
    state.page === 'settings' &&
    forms.size &&
    (page !== 'settings' || (!!options.settings && options.settings !== state.settings))
  ) {
    protectSettings(() => go(page, options, true))
    return
  }
  if (options.project === '') {
    putRaw('adc_current_project_id', '')
    setSession({ project: '' })
  }
  visit(
    authorize(
      { page, project: options.project ?? state.project, settings: options.settings ?? state.settings },
      state.role,
    ),
  )
}
export function observeRoutes() {
  const navigate = () => {
    const state = snapshot(),
      next = parseRoute(location.hash, state.role)
    if (state.page === 'settings' && forms.size) {
      setUrl(state, true)
      protectSettings(() => visit(next, true))
    } else visit(next, true)
  }
  setUrl(initialRoute, true)
  window.addEventListener('hashchange', navigate)
  return () => window.removeEventListener('hashchange', navigate)
}
export function open(layer: Overlay) {
  setSession((s) => ({
    overlays: [...s.overlays, layer],
    // Opening a candidate from its card also acknowledges that task's toast.
    notices:
      layer.kind === 'pick-result'
        ? s.notices.filter((item) => item.action?.choiceFor !== layer.task.id)
        : s.notices,
  }))
}
export function close(layer?: Overlay) {
  setSession((s) => ({
    overlays: layer ? s.overlays.filter((item) => item !== layer) : s.overlays.slice(0, -1),
  }))
}
export function notify(message: string, error = false, action?: Toast['action']) {
  const id = uid('toast')
  setSession((s) => ({
    notices: [...s.notices.filter((n) => n.message !== message).slice(-2), { message, id, error, action }],
  }))
  setTimeout(() => dismiss(id), action ? 8000 : error ? 6500 : 2850)
}
export const dismiss = (id: string) => setSession((s) => ({ notices: s.notices.filter((t) => t.id !== id) }))
export const report = (error: unknown) => notify(errorMessage(error), true)
export const copy = async (value: string) => {
  try {
    await navigator.clipboard.writeText(value)
    notify('已复制到剪贴板')
  } catch {
    notify('无法访问剪贴板，请手动复制。', true)
  }
}
export function toggleFavorite(key: string) {
  const { favorites, name } = snapshot()
  const next = favorites.includes(key) ? favorites.filter((f) => f !== key) : [...favorites, key]
  setSession({ favorites: next })
  write('astra.favorites.' + name, next)
}
export function setDraft(pid: string, draft: Draft, focus = false, checkpoint = focus) {
  setSession((s) => {
    const book = stash(s, pid, draft, checkpoint)
    return {
      ...book,
      draftStorageError: !saveBook(s.role + '.' + s.name, book),
      focusRequest: s.focusRequest + Number(focus && pid === STREAM),
      mobileEditor:
        s.mobileEditor ||
        (focus &&
          (pid === STREAM
            ? ['create', 'history'].includes(s.page)
            : s.page === 'canvas' && s.project === pid)),
    }
  })
}
export function loadDraft(pid: string, template: string, source?: string, mode?: string) {
  const s = snapshot()
  if (pid !== STREAM) {
    const recent = recentDraft(s, pid, source, template, mode)
    if (recent) return recent
  }
  const wanted = { ...blank(template), source, values: mode ? { mode } : {} }
  const active = s.drafts[pid]
  const key = draftKey(pid, wanted)
  if (active && draftKey(pid, active) === key) return active
  return s.preserved[key] ?? wanted
}
export function restoreDraft(pid: string) {
  const previous = snapshot().previous[pid]
  if (!previous) return
  setDraft(pid, previous, true)
  notify('已切换到上一份草稿')
}
export function editDraft(pid: string, patch: Partial<Draft>) {
  setDraft(pid, { ...(snapshot().drafts[pid] ?? blank()), ...patch })
}
export function editFields(pid: string, fields: Record<string, unknown>) {
  editDraft(pid, { values: { ...snapshot().drafts[pid]?.values, ...fields } })
}
export function useInStudio(draft: Draft) {
  go('create')
  setDraft(STREAM, draft, true)
}
export function currentTemplates() {
  return cache.getQueryData<Template[]>(['templates']) ?? []
}
