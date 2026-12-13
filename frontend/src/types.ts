export type ExecutionMode =
  'mock' | 'runninghub_workflow' | 'runninghub_webapp' | 'comfyui' | 'model_api' | 'local_cli'

export type ModelProviderType = 'openai_images' | 'openai_chat_image' | 'gemini_native' | 'local_cli'

export type UserRole = 'member' | 'director' | 'admin'

export interface ModelEndpoint {
  id: string
  name: string
  provider_type: ModelProviderType
  base_url: string
  api_key: string
  model_name: string
  supports_reference_image: boolean
  enabled: boolean
  is_configured: boolean
}

export interface CliProviderStatus {
  id: 'codex' | 'antigravity' | 'dreamina' | 'kling' | string
  name: string
  model_id: string
  binary_name: string
  custom_binary_path: string
  detected: boolean
  resolved_path: string | null
  logged_in: boolean
  account_label: string | null
  supports_reference_image: boolean
  max_reference_images: number
  enabled: boolean
  implementation_status: 'ready' | 'adapter_ready' | string
  status_message: string
  last_success?: string | null
  last_failure?: string | null
  last_failure_code?: string | null
}

export interface LlmConfig {
  provider_type: 'openai_chat' | 'gemini_native'
  base_url: string
  api_key: string
  is_configured: boolean
  model_name: string
  supports_vision: boolean
  timeout_seconds: number
}

export interface PromptOptimizerConfig {
  system_prompt: string
  default_system_prompt: string
  temperature: number
  updated_at?: string
}

export interface PromptOptimizeResult {
  original_prompt: string
  optimized_prompt: string
  used_model: string
  applied_direction: string
}

export interface HealthInfo {
  mode: 'mock' | 'live'
  version: string
}

export interface SettingsInfo {
  base_url: string
  mock_mode: boolean
  api_key: string
  vault_server_url: string
}

export interface Project {
  kind: 'canvas' | 'creation_stream'
  id: string
  name: string
  description: string
  cover_asset_id: string | null
  cover_url: string | null
  image_count: number
  created_at: string
  updated_at: string
}

export interface UiField {
  key: string
  label: string
  type: 'image' | 'mask' | 'select' | 'slider' | 'number' | 'textarea' | 'text' | 'toggle'
  required?: boolean
  options?: string[]
  option_labels?: Record<string, string>
  min?: number
  max?: number
  step?: number
  default?: string | number | boolean
  visible_if?: Record<string, unknown>
  required_if?: Record<string, unknown>
}

export interface NodeFieldMapping {
  nodeId: string
  fieldName: string
}

export interface Template {
  revision?: number
  custom_form?: boolean
  cover_url?: string
  id: string
  name: string
  category: 'spatial' | 'graphic' | 'refine'
  description: string
  execution_mode: ExecutionMode
  runninghub_id: string | null
  is_bound: boolean
  builtin_routing: boolean
  workflow_ids: Record<string, string>
  model_id: string | null
  field_mappings: Record<string, NodeFieldMapping>
  ui_schema: { fields: UiField[] }
}

export interface Asset {
  id: string
  project_id: string
  kind: 'upload' | 'mask' | 'output'
  url: string
  width: number
  height: number
  mime_type: string
  is_adopted: boolean
  parent_asset_id: string | null
  source_task_id: string | null
  created_at: string
}

export interface Task {
  id: string
  client_request_id: string
  model_id: string | null
  workflow_code: string | null
  workflow_name?: string | null
  runninghub_id: string | null
  submitted_prompt: string | null
  error_code: string | null
  candidate_count?: number
  project_id: string
  template_id: string
  source_node_id: string | null
  parent_asset_id: string | null
  inputs: Record<string, unknown>
  effective_inputs: Record<string, unknown>
  execution_mode: ExecutionMode
  status: 'queued' | 'running' | 'succeeded' | 'failed'
  progress: number
  remote_task_id: string | null
  error_message: string | null
  cost_info: Record<string, unknown>
  output_asset_ids: string[]
  output_assets: Asset[]
  created_at: string
  updated_at: string
}

export interface CanvasNode {
  id: string
  asset_id: string
  url: string
  title: string
  kind: 'upload' | 'output' | 'mask'
  x: number
  y: number
  width: number
  height: number
  template_id?: string | null
  task_id?: string | null
  parent_asset_id?: string | null
  prompt?: string
  mime_type?: string
  origin_asset_id?: string
  origin_project_id?: string
  origin_vault_id?: string
  origin_task_id?: string
  origin_template_id?: string
  origin_preset_id?: string
  origin_parent_id?: string
  group_label?: string | null
}

export interface CanvasEdge {
  id: string
  source: string
  target: string
  label?: string
}

export interface CanvasViewport {
  x: number
  y: number
  zoom: number
}

export interface CanvasData {
  project_id: string
  revision: number
  viewport: CanvasViewport
  nodes: CanvasNode[]
  edges: CanvasEdge[]
}

// --- Phase 2: Team Asset Vault, Derived Style Presets & AI Auto-Classification ---

export type VaultSourceType = 'generated' | 'template_sync' | 'local_upload'
export type VaultSubmissionType = 'asset' | 'template'
export type VaultStatus = 'pending' | 'approved' | 'rejected' | 'archived'
export type VaultDirection = 'spatial' | 'graphic'

export const VAULT_TAXONOMY: Record<VaultDirection, readonly string[]> = {
  spatial: ['展厅空间', '白模参考', '商业美陈', '造型与展台', '材质灯光参考'],
  graphic: ['海报与主视觉', '图标与素材', '导视与物料', '排版与版式', '纹理与底图'],
}

export interface VaultReferenceAsset {
  index: number
  url: string
  role: string
  width?: number
  height?: number
}

export interface VaultItem {
  id: string
  source_type: VaultSourceType
  submission_type: VaultSubmissionType
  preset_name: string | null
  linked_preset_id: string | null
  source_asset_id: string | null
  source_project_id?: string | null
  url: string
  svg_url: string | null
  width: number
  height: number
  mime_type: string
  asset_format: 'png' | 'jpg' | 'webp' | 'transparent_png' | 'svg' | string
  prompt: string | null
  reference_assets: VaultReferenceAsset[]
  engine_label: string | null
  template_id: string | null
  model_id: string | null
  params: Record<string, unknown>
  direction: VaultDirection
  sub_category: string
  tags: string[]
  ai_classified: boolean
  status: VaultStatus
  applicant_name: string
  reviewer_name: string | null
  reject_reason: string | null
  remix_count: number
  import_count: number
  canvas_count?: number
  reference_count?: number
  download_count: number
  created_at: string
  reviewed_at: string | null
}

export interface VaultStatusSummary {
  vault_id: string
  status: VaultStatus
  submission_type: VaultSubmissionType
  preset_name?: string | null
  linked_preset_id?: string | null
}

export interface StylePreset {
  id: string
  vault_item_id: string
  name: string
  base_template_id: string
  cover_url: string
  prompt: string
  reference_assets: VaultReferenceAsset[]
  params: Record<string, unknown>
  direction: VaultDirection
  sub_category: string
  tags: string[]
  usage_count: number
  creator_name: string
  created_at: string
}
