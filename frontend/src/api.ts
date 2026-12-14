import type { WorkflowSpec } from './settings/workflowSpec.ts'
import type {
  Asset,
  CanvasData,
  CliProviderStatus,
  ExecutionMode,
  HealthInfo,
  LlmConfig,
  ModelEndpoint,
  NodeFieldMapping,
  Project,
  PromptOptimizerConfig,
  PromptOptimizeResult,
  SettingsInfo,
  StylePreset,
  Task,
  Template,
  UserRole,
  VaultDirection,
  VaultItem,
  VaultSourceType,
  VaultStatusSummary,
  VaultSubmissionType,
} from './types.ts'

export const STREAM = 'creation_stream'
export type Identity = { name: string; role: UserRole }
export type Inputs = Record<string, unknown>
export type TaskRequest = Pick<Task, 'client_request_id' | 'project_id' | 'template_id' | 'inputs'> &
  Partial<Pick<Task, 'model_id' | 'parent_asset_id' | 'source_node_id'>> & {
    expected_route?: { execution_mode: ExecutionMode; target_id: string | null; revision?: number }
  }
export type CopiedRef = { role: string; field?: string | null; asset: Asset }
export type Submission = { asset_id: string; submission_type: VaultSubmissionType; preset_name?: string }
export type Review = {
  action: 'approve' | 'reject'
  preset_name?: string
  direction?: VaultDirection
  sub_category?: string
  tags?: string[]
  reject_reason?: string
}
export type GalleryFilters = {
  direction?: VaultDirection | ''
  sub_category?: string
  source_type?: VaultSourceType | ''
  q?: string
  sort?: 'latest' | 'most_remixed' | 'most_downloaded'
  limit?: number
  offset?: number
}
export type QueueFilters = {
  status?: 'pending' | 'approved' | 'rejected' | 'all'
  submission_type?: VaultSubmissionType | 'all'
}
export type Binding = {
  execution_mode: ExecutionMode
  runninghub_id: string | null
  field_mappings: Record<string, NodeFieldMapping>
}

export class ApiError extends Error {
  code: string
  status: number
  constructor(message: string, code = 'NETWORK', status = 0) {
    super(message)
    this.code = code
    this.status = status
  }
}
let actor: Identity = { name: '张伟', role: 'member' }
export function identify(identity: Identity) {
  actor = identity
}
const id = encodeURIComponent
function query(filters: Record<string, unknown> = {}) {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(filters))
    if (value != null && String(value).trim() !== '') params.set(key, String(value).trim())
  return params.size ? '?' + params.toString() : ''
}
export async function send(url: string, method = 'GET', body?: unknown, signal?: AbortSignal) {
  if (!url.startsWith('/api/v1/')) throw new ApiError('无法访问此文件地址。', 'INVALID_URL')
  const form = body instanceof FormData
  const headers = new Headers({ 'X-Actor-Name': id(actor.name), 'X-Actor-Role': actor.role })
  if (!form && body !== undefined) headers.set('Content-Type', 'application/json')
  try {
    return await fetch(url, {
      method,
      headers,
      body: form ? body : JSON.stringify(body),
      signal,
      redirect: 'error',
    })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new ApiError('连接中断，请检查本地服务。')
  }
}
export async function failure(res: Response) {
  const payload = await res.json().catch(() => null)
  const error = payload?.error
  const detail = Array.isArray(error?.detail)
    ? error.detail
        .map((item: { field?: string }) => item.field?.replace(/^body\.?/, ''))
        .filter(Boolean)
        .join('、')
    : ''
  return new ApiError(
    (error?.message || '服务响应异常（HTTP ' + res.status + '）') + (detail ? '（' + detail + '）' : ''),
    error?.code || 'HTTP_' + res.status,
    res.status,
  )
}
export async function request<T>(
  path: string,
  method = 'GET',
  body?: unknown,
  signal?: AbortSignal,
): Promise<T> {
  const response = await send('/api/v1' + path, method, body, signal)
  if (!response.ok) throw await failure(response)
  const value = await response.json().catch(() => null)
  if (value?.ok !== true)
    throw new ApiError(
      value?.error?.message || '服务返回了无法识别的数据。',
      value?.error?.code || 'INVALID_RESPONSE',
      response.status,
    )
  return value.data
}
export function upload<T>(path: string, file: File, fields: Record<string, string> = {}) {
  const form = new FormData()
  form.append('file', file)
  for (const [name, value] of Object.entries(fields)) form.append(name, value)
  return request<T>(path, 'POST', form)
}
export const api = {
  health: () => request<HealthInfo>('/health'),
  settings: () => request<SettingsInfo>('/settings'),
  configure: (settings: Partial<SettingsInfo>) => request<SettingsInfo>('/settings', 'PUT', settings),
  testHub: () => request<{ connected: boolean; account: Inputs }>('/settings/test-runninghub', 'POST'),
  models: () => request<ModelEndpoint[]>('/models'),
  saveModel: (key: string, values: Partial<Omit<ModelEndpoint, 'id' | 'is_configured'>>) =>
    request<ModelEndpoint>('/models/' + id(key), 'PUT', values),
  deleteModel: (key: string) => request<{ id: string }>('/models/' + id(key), 'DELETE'),
  testModel: (key: string) =>
    request<{ connected: boolean; detail: { model_name: string; message: string } }>(
      '/models/' + id(key) + '/test',
      'POST',
    ),
  providers: () => request<CliProviderStatus[]>('/cli-providers'),
  detect: (key: string, custom_binary_path?: string) =>
    request<CliProviderStatus>('/cli-providers/' + id(key) + '/detect', 'POST', { custom_binary_path }),
  updateProvider: (key: string, patch: Partial<Pick<CliProviderStatus, 'custom_binary_path' | 'enabled'>>) =>
    request<CliProviderStatus>('/cli-providers/' + id(key), 'PUT', patch),
  llm: () => request<LlmConfig>('/llm/config'),
  saveLlm: (values: Partial<Omit<LlmConfig, 'is_configured'>>) =>
    request<LlmConfig>('/llm/config', 'PUT', values),
  testLlm: () => request<{ connected: boolean; model_name: string; latency_ms: number }>('/llm/test', 'POST'),
  optimizer: () => request<PromptOptimizerConfig>('/prompt-optimizer/config'),
  saveOptimizer: (values: { system_prompt?: string; temperature?: number; reset_default?: boolean }) =>
    request<PromptOptimizerConfig>('/prompt-optimizer/config', 'PUT', values),
  optimize: (payload: {
    prompt: string
    direction?: VaultDirection | 'auto'
    target_engine?: 'auto' | 'commercial_zh' | 'comfy_en'
    reference_asset_ids?: string[]
    override_system_prompt?: string
  }) => request<PromptOptimizeResult>('/prompts/optimize', 'POST', payload),
  recommend: (prompt: string, has_reference_images: boolean, signal?: AbortSignal) =>
    request<{ template_id: string | null }>(
      '/prompts/recommend-template',
      'POST',
      { prompt, has_reference_images },
      signal,
    ),
  templates: () => request<Template[]>('/templates'),
  workflow: (key: string, signal?: AbortSignal) =>
    request<WorkflowSpec>('/templates/' + id(key) + '/definition', 'GET', undefined, signal),
  publishWorkflow: (body: WorkflowSpec, key?: string) =>
    request<Template>(key ? '/templates/' + id(key) : '/templates', key ? 'PUT' : 'POST', body),
  removeWorkflow: (t: Template) =>
    request<{ id: string }>('/templates/' + id(t.id) + '?revision=' + t.revision, 'DELETE'),
  restoreWorkflow: (key: string, revision = 0) =>
    request<Template>('/templates/' + id(key) + '/restore?revision=' + revision, 'POST'),
  bind: (key: string, body: Binding) => request<Template>('/templates/' + id(key) + '/binding', 'PUT', body),
  projects: () => request<Project[]>('/projects'),
  createProject: (name: string, description = '') =>
    request<Project>('/projects', 'POST', { name, description, kind: 'canvas' }),
  updateProject: (key: string, patch: Partial<Pick<Project, 'name' | 'description' | 'cover_asset_id'>>) =>
    request<Project>('/projects/' + id(key), 'PATCH', patch),
  deleteProject: (key: string) => request<{ id: string }>('/projects/' + id(key), 'DELETE'),
  canvas: (key: string) => request<CanvasData>('/projects/' + id(key) + '/canvas'),
  saveCanvas: (
    key: string,
    canvas: Pick<CanvasData, 'nodes' | 'edges' | 'viewport'> & { expected_revision: number },
  ) => request<CanvasData>('/projects/' + id(key) + '/canvas', 'PUT', canvas),
  assets: (key: string, filters?: { kind?: Asset['kind']; is_adopted?: boolean }) =>
    request<Asset[]>('/projects/' + id(key) + '/assets' + query(filters)),
  upload: (file: File, project_id: string, kind: 'upload' | 'mask' = 'upload', parent_asset_id?: string) =>
    upload<Asset>('/assets/upload', file, {
      project_id,
      kind,
      ...(parent_asset_id ? { parent_asset_id } : {}),
    }),
  adopt: (asset: Asset) =>
    request<Asset>('/assets/' + id(asset.id), 'PATCH', { is_adopted: !asset.is_adopted }),
  file: async (url: string, signal?: AbortSignal) => {
    const response = await send(url, 'GET', undefined, signal)
    if (!response.ok) throw await failure(response)
    return response.blob()
  },
  submit: (payload: TaskRequest) => request<Task>('/tasks', 'POST', payload),
  choose: (task: Task, index: number) =>
    request<Task>('/tasks/' + id(task.id) + '/choose', 'POST', { index, project_id: task.project_id }),
  candidate: (task: Task, index: number) =>
    '/api/v1/tasks/' + id(task.id) + '/candidates/' + index + '?project_id=' + id(task.project_id),
  task: (key: string, signal?: AbortSignal) => request<Task>('/tasks/' + id(key), 'GET', undefined, signal),
  tasks: (key: string, signal?: AbortSignal) =>
    request<Task[]>(
      key === STREAM ? '/creation/tasks' : '/projects/' + id(key) + '/tasks',
      'GET',
      undefined,
      signal,
    ),
  apply: (body: Submission) => request<VaultItem>('/vault/submissions', 'POST', body),
  uploadReference: (file: File) => upload<VaultItem>('/vault/uploads', file),
  statuses: (project_id: string) =>
    request<Record<string, VaultStatusSummary>>('/vault/statuses' + query({ project_id })),
  libraryItem: (key: string, signal?: AbortSignal) =>
    request<VaultItem>('/vault/items/' + id(key), 'GET', undefined, signal),
  mySubmissions: (signal?: AbortSignal) =>
    request<VaultItem[]>('/vault/my-submissions', 'GET', undefined, signal),
  gallery: (filters: GalleryFilters = {}, signal?: AbortSignal) =>
    request<VaultItem[]>('/vault/items' + query(filters), 'GET', undefined, signal),
  queue: (filters: QueueFilters = {}, signal?: AbortSignal) =>
    request<{ pending_count: number; items: VaultItem[] }>(
      '/vault/submissions' + query(filters),
      'GET',
      undefined,
      signal,
    ),
  review: (key: string, payload: Review) =>
    request<VaultItem>('/vault/submissions/' + id(key) + '/review', 'POST', payload),
  classify: (key: string) => request<VaultItem>('/vault/submissions/' + id(key) + '/reclassify', 'POST'),
  archive: (key: string) => request<{ id: string }>('/vault/items/' + id(key), 'DELETE'),
  import: (key: string, project_id: string, action: 'import_canvas' | 'remix' | 'use_as_reference') =>
    request<{ asset: Asset; reference_assets: CopiedRef[] }>(
      '/vault/items/' + id(key) + '/import-to-project',
      'POST',
      { project_id, action },
    ),
  track: (key: string, action: 'download' | 'remix' | 'import_canvas') =>
    request<{ ok: boolean }>('/vault/items/' + id(key) + '/track', 'POST', { action }),
  presets: (sort: 'latest' | 'popular' = 'latest') =>
    request<StylePreset[]>('/style-presets' + query({ sort })),
  usePreset: (key: string, project_id: string) =>
    request<{ preset: StylePreset; reference_assets: CopiedRef[] }>(
      '/style-presets/' + id(key) + '/use',
      'POST',
      { project_id },
    ),
  retirePreset: (key: string) => request<{ id: string }>('/style-presets/' + id(key), 'DELETE'),
}
