import type { Asset, Task } from '../types.ts'
export function uid(prefix: string) {
  return (
    prefix +
    '_' +
    (globalThis.crypto?.randomUUID?.() ?? Date.now() + '_' + Math.random().toString(36).slice(2))
  )
}
export function read<T>(key: string, fallback: T): T {
  try {
    const value = localStorage.getItem(key)
    return value === null ? fallback : (JSON.parse(value) ?? fallback)
  } catch {
    return fallback
  }
}
export function write(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value))
    return true
  } catch {
    return false
  }
}
export const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : '操作没有完成，请稍后重试。'
export const current = (t: Task) => t.status === 'running' || t.status === 'queued'
export const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
export function formatTime(value?: string | null, full = false) {
  if (!value) return '—'
  const d = new Date(value)
  return new Intl.DateTimeFormat('zh-CN', {
    year: full ? 'numeric' : undefined,
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).format(d)
}
export const dimensions = (asset: Pick<Asset, 'width' | 'height'>) => asset.width + ' × ' + asset.height
export const ratioOf = (value: unknown, fallback = 1) => {
  const [w, h] = String(value).split(':').map(Number)
  return w > 0 && h > 0 ? w / h : fallback
}
export function fileExtension(mime: string) {
  return (
    ({ 'image/svg+xml': 'svg', 'image/jpeg': 'jpg', 'image/x-icon': 'ico' } as Record<string, string>)[
      mime
    ] ||
    mime.split('/')[1] ||
    'png'
  )
}
export function saveFile(blob: Blob, name: string) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  document.body.appendChild(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 30000)
}
export function isTyping(target: EventTarget | null) {
  return target instanceof Element && !!target.closest('input,textarea,select,[contenteditable="true"]')
}
export function imageFiles(list: FileList | File[]) {
  return Array.from(list).filter(
    (f) => f.type.startsWith('image/') || /\.(png|jpe?g|gif|webp|tiff?|bmp|avif|ico)$/i.test(f.name),
  )
}
export const paramLabels: Record<string, string> = {
  aspect_ratio: '画幅',
  resolution: '分辨率',
  new_resolution: '目标长边',
  batch_size: '张数',
  mode: '处理方式',
  style: '风格',
  background: '背景',
  strength: '结构还原度',
  denoise: '重绘幅度',
  style_weight: '风格强度',
  engine: '渲染引擎',
  seed: '随机种子',
  noise_seed: '噪声种子',
  width: '宽',
  height: '高',
  guidance: '引导系数',
}
export const engineNames: Record<string, string> = {
  comfyui: 'ComfyUI 直连',
  runninghub_workflow: 'RunningHub 工作流',
  runninghub_webapp: 'RunningHub 应用',
  local_cli: '本机 CLI',
  model_api: '模型 API',
  mock: '模拟生成',
}
export function printable(value: unknown) {
  if (typeof value === 'object') return JSON.stringify(value)
  const labels: Record<string, string> = {
    cli_codex: '本机 GPT',
    cli_antigravity: '本机 Gemini',
    '1k': '1K',
    '2k': '2K',
    commercial: 'Nano Banana',
    opensource: 'Depth + Redux',
    edit: '指令改图',
    global: '全局优化',
    inpaint: '涂抹重绘',
    upscale: '高清放大',
  }
  return labels[String(value)] ?? String(value)
}
export const mayPublish = (task?: Task) =>
  !!(
    task &&
    task.status === 'succeeded' &&
    task.template_id !== 'free_create' &&
    !task.model_id &&
    ['runninghub_workflow', 'runninghub_webapp', 'comfyui', 'mock'].includes(task.execution_mode)
  )
