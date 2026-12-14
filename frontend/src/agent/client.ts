import { ApiError, failure, request, send, upload } from '../api.ts'
import type { Task } from '../types.ts'

export type AgentConfig = { dify_base_url: string; dify_api_key: string; dify_configured: boolean }
export type Marker = { index: number; x: number; y: number; label: string }
export type Reference = { node_id: string; asset_id: string; markers: Marker[] }
export type Attachment = {
  attachment_id: string
  kind: 'image' | 'pptx' | 'txt' | 'pdf'
  filename: string
  size_bytes: number
  preview_url: string | null
}
export type PlanItem = {
  id: string
  title: string
  prompt: string
  route_type: 'model' | 'template'
  purpose: string
  model_id: string | null
  template_id: string | null
  route_reason: string
  reference_node_ids: string[]
  batch_size: number
  aspect_ratio: string
  enabled: boolean
}
export type Plan = {
  trial_workflow?: 'WF1' | 'WF2'
  reference_assets: Record<string, string>
  plan_id: string
  plan_title: string
  summary: string
  items: PlanItem[]
  channel_names: Record<string, string>
  status: 'draft' | 'executed'
  executed_task_ids: string[]
}
export type Message = {
  id: string
  client_request_id: string
  role: 'user' | 'assistant'
  content: string
  attachments: Attachment[]
  references: Reference[]
  plan_card: Plan | null
}
export type Turn = {
  client_request_id: string
  message: string
  references: Reference[]
  attachment_ids: string[]
}
type Execution = { tasks: { item_id: string; group_label: string; task: Task }[] }
export type StreamEvent =
  | { event: 'status'; data: { phase: string; label: string } }
  | { event: 'delta'; data: { text: string } }
  | { event: 'plan_card'; data: { message_id: string; plan: Plan } }
  | { event: 'done'; data: { message_id: string } }
  | { event: 'error'; data: { code: string; message: string } }

function route(pid: string) {
  return '/projects/' + encodeURIComponent(pid) + '/agent'
}

export async function readEvents(body: ReadableStream<Uint8Array>, receive: (e: StreamEvent) => void) {
  const reader = body.getReader(),
    decoder = new TextDecoder()
  let pending = '',
    done = false
  try {
    while (!done) {
      const next = await reader.read()
      pending += decoder.decode(next.value, { stream: !next.done })
      const packets = pending.split(/\r?\n\r?\n/)
      pending = packets.pop()!
      for (const packet of packets) {
        const event = packet.match(/^event: *(.*)$/m)?.[1]
        if (!event || !['status', 'delta', 'plan_card', 'done', 'error'].includes(event)) continue
        const lines = packet
          .split(/\r?\n/)
          .filter((s) => s.startsWith('data:'))
          .map((s) => s.slice(5))
        const data = JSON.parse(lines.join('\n'))
        if (event === 'error') throw new ApiError(data.message, data.code)
        receive({ event, data } as StreamEvent)
        if (event === 'done') {
          done = true
          break
        }
      }
      if (next.done || pending.length > 1024 * 1024) break
    }
    if (!done) throw new ApiError('回复中断，已保留输入内容。请重试。', 'INCOMPLETE_STREAM')
  } finally {
    reader.releaseLock()
  }
}

export const agent = {
  config: () => request<AgentConfig>('/agent/config'),
  update: (dify_base_url: string, dify_api_key?: string, clear_key = false) =>
    request<AgentConfig>('/agent/config', 'PUT', { dify_base_url, dify_api_key, clear_key }),
  test: () => request<{ app_name: string; file_upload: boolean }>('/agent/test', 'POST'),
  history: (pid: string, signal?: AbortSignal) =>
    request<Message[]>(route(pid) + '/messages', 'GET', undefined, signal),
  reset: (pid: string) => request(route(pid) + '/reset', 'POST'),
  attach: (pid: string, file: File) => upload<Attachment>(route(pid) + '/attachments', file),
  execute: (
    pid: string,
    plan: string,
    client_request_id: string,
    items: PlanItem[],
    confirm_workflow?: Plan['trial_workflow'],
  ) =>
    request<Execution>(route(pid) + '/plans/' + encodeURIComponent(plan) + '/execute', 'POST', {
      client_request_id,
      items,
      confirm_workflow,
    }),
  async chat(pid: string, body: Turn, receive: (e: StreamEvent) => void, signal: AbortSignal) {
    const response = await send('/api/v1' + route(pid) + '/chat', 'POST', body, signal)
    if (!response.ok) throw await failure(response)
    if (!response.body) throw new ApiError('未收到助手的回复。')
    await readEvents(response.body, receive)
  },
}
