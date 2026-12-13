import type { Task } from '../types.ts'
import { engineNames, printable } from '../core/util.ts'
import { titleForTask } from './workflows.ts'

export const taskEngine = (task: Task) =>
  task.execution_mode === 'mock'
    ? '模拟生成'
    : task.execution_mode === 'local_cli'
      ? task.model_id
        ? printable(task.model_id)
        : '本机生图'
      : task.execution_mode.startsWith('runninghub')
        ? 'RunningHub' + (task.workflow_code ? ' · ' + task.workflow_code : '')
        : engineNames[task.execution_mode]
export const taskCaption = (t: Task) =>
  String(t.inputs.prompt || titleForTask(t))
    .replace(/\s+/g, ' ')
    .slice(0, 16)
    .replace(/[，。、！？,\s]+$/, '') + (String(t.inputs.prompt || '').length > 16 ? '…' : '')
export function elapsed(task: Task, now = Date.now()) {
  const end = ['succeeded', 'failed'].includes(task.status) ? Date.parse(task.updated_at) : now
  const seconds = Math.max(0, Math.floor((end - Date.parse(task.created_at)) / 1000))
  if (!Number.isFinite(seconds)) return '计时中'
  return seconds < 60
    ? seconds + ' 秒'
    : Math.floor(seconds / 60) + ' 分 ' + String(seconds % 60).padStart(2, '0') + ' 秒'
}
export function taskStage(t: Task) {
  if (t.status === 'queued') return t.execution_mode === 'local_cli' ? '等待本机执行' : '等待执行'
  if (t.execution_mode === 'mock') return '模拟生成中'
  if (t.execution_mode === 'local_cli') return '本机生成中'
  if (t.execution_mode.startsWith('runninghub')) return t.remote_task_id ? '工作流执行中' : '正在提交工作流'
  return '图像生成中'
}
export function problem(t: Task) {
  const msg = t.error_message || '生成失败，请查看原参数和渠道状态。'
  if (t.error_code === 'CLI_RATE_LIMITED') return msg + ' 原稿已保留，不会自动重发。'
  if (/429|限流|配额已用完|超出额度|额度已用尽|RESOURCE_EXHAUSTED/i.test(msg))
    return '渠道限制了本次请求。' + msg + ' 原稿已保留，不会自动重发。'
  if (t.error_code === 'CLI_CONNECTION_FAILED') return msg + ' 此任务不会自动重发。'
  if (/超时|timeout/i.test(msg)) return msg + ' 请先在原渠道核对任务，再决定是否重发。'
  const files = msg.match(/生成了\s*(\d+)\s*个可收取的图像文件.*?请求为\s*(\d+)/)
  if (files) {
    if (!Number(files[1]))
      return '本机没有返回可接收的图片。可能与工具调用、额度或文件交付有关，请先检查本机渠道。没有自动重试。'
    return (
      '本机返回 ' +
      files[1] +
      ' 张，请求 ' +
      files[2] +
      ' 张。本次未自动选片，已保留任务记录。请先核对原始输出，避免重复消耗。'
    )
  }
  return msg
}
