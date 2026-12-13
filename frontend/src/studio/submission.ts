import { api, ApiError, type TaskRequest } from '../api.ts'
import { read, write } from '../core/util.ts'

type Transport = Pick<typeof api, 'submit' | 'tasks'>
const pending = new Set<string>()
const unresolved = new Map<string, string>()

// Key each unresolved submission separately. Another generation in the same
// project must not evict an uncertain response. Never persist the prompt here.
async function receipt(body: TaskRequest) {
  // A changed estimate must not give an uncertain earlier operation a fresh id.
  const input = JSON.stringify(
    { ...body, client_request_id: undefined, expected_route: undefined },
    (_key, v) => {
      if (!v || typeof v !== 'object' || Array.isArray(v)) return v
      return Object.fromEntries(
        Object.keys(v)
          .sort()
          .map((k) => [k, v[k]]),
      )
    },
  )
  if (!globalThis.crypto?.subtle) return { key: input, persist: false }
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(input))
  const token = Array.from(new Uint8Array(digest), (v) => v.toString(16).padStart(2, '0')).join('')
  return { key: 'astra.receipt.' + token, persist: true }
}
function forget(key: string, persist: boolean) {
  unresolved.delete(key)
  if (persist)
    try {
      localStorage.removeItem(key)
    } catch {
      /* Storage may be unavailable in private windows. */
    }
}
export async function submitOnce(body: TaskRequest, transport: Transport = api) {
  const pid = body.project_id
  if (pending.has(pid)) throw new Error('请求正在提交，请稍候。')
  pending.add(pid)
  try {
    const { key, persist } = await receipt(body)
    const previous = unresolved.get(key) ?? (persist ? read<string>(key, '') : '')
    const id = previous || body.client_request_id
    unresolved.set(key, id)
    if (persist) write(key, id)
    try {
      const task = await transport.submit({ ...body, client_request_id: id })
      forget(key, persist)
      return task
    } catch (error) {
      // A structured validation or permission error definitively rejected the task.
      // A dropped connection, timeout or bad gateway leaves its outcome uncertain.
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500 &&
        error.status !== 408 &&
        !error.code.startsWith('HTTP_')
      ) {
        forget(key, persist)
        throw error
      }
      const tasks = await transport.tasks(pid).catch(() => [])
      const existing = tasks.find((t) => t.client_request_id === id)
      if (!existing) throw new Error('提交结果未知，先检查任务记录。以相同参数再次提交会沿用请求号。')
      forget(key, persist)
      return existing
    }
  } finally {
    pending.delete(pid)
  }
}
