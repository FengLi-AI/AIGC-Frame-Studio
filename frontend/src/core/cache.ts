import { QueryClient, useQuery } from '@tanstack/react-query'
import { useEffect, useState } from 'react'
import { api, STREAM, type Identity } from '../api.ts'
import type { Asset, Task, Project } from '../types.ts'
import { current } from './util.ts'

export const cache = new QueryClient({
  defaultOptions: {
    queries: { retry: false, staleTime: 12000, networkMode: 'always', refetchOnWindowFocus: true },
    mutations: { retry: false, networkMode: 'always' },
  },
})
export const useHealth = () => useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 60000 })
export const useSettings = () => useQuery({ queryKey: ['settings'], queryFn: api.settings })
export const useModels = () => useQuery({ queryKey: ['models'], queryFn: api.models })
export const useProviders = () => useQuery({ queryKey: ['providers'], queryFn: api.providers })
export const useTemplates = () => useQuery({ queryKey: ['templates'], queryFn: api.templates })
export const useProjects = () => useQuery({ queryKey: ['projects'], queryFn: api.projects })
export const usePresets = (order: 'latest' | 'popular' = 'latest') =>
  useQuery({ queryKey: ['presets', order], queryFn: () => api.presets(order), refetchInterval: 45000 })
export const useAssets = (pid: string) =>
  useQuery({ queryKey: ['assets', pid], queryFn: () => api.assets(pid), enabled: !!pid })
export const useStatuses = (pid: string) =>
  useQuery({
    queryKey: ['statuses', pid],
    queryFn: () => api.statuses(pid),
    enabled: !!pid,
    refetchInterval: 30000,
  })
export const usePending = (actor: Identity) =>
  useQuery({
    queryKey: ['queue', actor, 'pending'],
    queryFn: ({ signal }) => api.queue({}, signal),
    enabled: actor.role !== 'member',
    select: (q) => q.pending_count,
    refetchInterval: 30000,
  })
export function useTasks(pid: string, monitor = false) {
  return useQuery({
    queryKey: ['tasks', pid],
    queryFn: ({ signal }) => api.tasks(pid, signal),
    enabled: !!pid,
    refetchInterval: monitor ? (q) => (q.state.data?.some(current) ? 12000 : 45000) : false,
  })
}
// Only the app header and active canvas own a poller. History, inspector and
// compare views subscribe to the shared query without adding more timers.
export function useTaskMonitor(pid: string) {
  const query = useTasks(pid, true)
  const key =
    query.data
      ?.filter(current)
      .map((t) => t.id)
      .join(',') ?? ''
  useEffect(() => {
    if (!key) return
    let busy = false,
      cursor = 0
    const ids = key.split(',')
    const controller = new AbortController()
    const interval = setInterval(async () => {
      if (busy || document.hidden) return
      busy = true
      try {
        const batch = Array.from(
          { length: Math.min(8, ids.length) },
          (_, i) => ids[(cursor + i) % ids.length],
        )
        cursor = (cursor + batch.length) % ids.length
        await Promise.allSettled(
          batch.map(async (tid) => {
            const t = await api.task(tid, controller.signal)
            if (!controller.signal.aborted) mergeTask(t)
          }),
        )
      } finally {
        busy = false
      }
    }, 850)
    return () => {
      clearInterval(interval)
      controller.abort()
    }
  }, [key])
  const done = query.data?.filter((t) => t.status === 'succeeded').length ?? 0
  useEffect(() => {
    if (!done) return
    void cache.invalidateQueries({ queryKey: ['assets', pid] })
    void cache.invalidateQueries({ queryKey: ['projects'] })
  }, [done, pid])
  return query
}
export function mergeTask(task: Task) {
  cache.setQueryData<Task[]>(['tasks', task.project_id], (old) => {
    const existing = old?.find((t) => t.id === task.id)
    if (existing && existing.updated_at > task.updated_at) return old
    if (!existing) return [task, ...(old ?? [])]
    return old?.map((t) => (t.id === task.id ? task : t))
  })
  if (task.output_assets.length) mergeAssets(task.project_id, task.output_assets)
}
export function mergeAssets(pid: string, added: Asset[]) {
  if (!added.length) return
  const byId = new Map(added.map((a) => [a.id, a]))
  cache.setQueryData<Asset[]>(['assets', pid], (old) =>
    old ? [...added, ...old.filter((a) => !byId.has(a.id))] : undefined,
  )
}
export function refresh(...keys: string[]) {
  for (const key of keys) void cache.invalidateQueries({ queryKey: [key] })
}
export function refreshVault() {
  refresh('presets', 'gallery', 'queue', 'statuses', 'my-submissions', 'library-item')
}
export function updateProject(project: Project) {
  cache.setQueryData<Project[]>(['projects'], (old) => [
    project,
    ...(old ?? []).filter((p) => p.id !== project.id),
  ])
  refresh('projects')
}
export function useDelay<T>(value: T, ms = 230, paused = false) {
  const [actual, set] = useState(value)
  useEffect(() => {
    if (paused || value === actual) return
    const timer = setTimeout(() => set(value), ms)
    return () => clearTimeout(timer)
  }, [value, ms, paused, actual])
  return actual
}
export { STREAM }
