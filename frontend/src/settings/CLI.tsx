import { useState } from 'react'
import { ChevronDown, RefreshCw, Terminal } from 'lucide-react'
import { api } from '../api'
import type { CliProviderStatus } from '../types'
import { cache, refresh, useProviders, useSettings, useHealth } from '../core/cache'
import { notify, useUnsavedSettings, setDraft, go, loadDraft, protectSettings } from '../core/session'
import { FREE } from '../studio/workflows'
import { STREAM } from '../api'
import { formatTime } from '../core/util'
import { Labeled, useJob } from '../ui/common'
import { Result, Switch } from './Shared'

function Channel({ provider: p }: { provider: CliProviderStatus }) {
  const [expanded, set] = useState(false)
  const [path, setPath] = useState<string>()
  const { busy, run } = useJob()
  useUnsavedSettings(path != null && path.trim() !== p.custom_binary_path)
  const mock = useSettings().data?.mock_mode
  function save(action: 'detect' | 'save' | 'toggle') {
    void run(async () => {
      const result =
        action === 'detect'
          ? await api.detect(p.id)
          : await api.updateProvider(
              p.id,
              action === 'save' ? { custom_binary_path: path?.trim() } : { enabled: !p.enabled },
            )
      cache.setQueryData<CliProviderStatus[]>(['providers'], (old) =>
        old?.map((row) => (row.id === p.id ? result : row)),
      )
      if (action === 'save') setPath(undefined)
      refresh('providers', 'models', 'health')
      notify(
        action === 'toggle'
          ? (result.enabled ? '已启用' : '已停用') + ' ' + result.binary_name
          : result.status_message,
      )
      if (!result.logged_in) set(true)
    })
  }
  const ready = p.implementation_status === 'ready'
  const state = !ready
    ? '适配中'
    : !p.detected
      ? '未安装'
      : !p.logged_in
        ? '未登录'
        : p.enabled
          ? '已登录'
          : '已停用'
  return (
    <section className="setting-block cli-row">
      <div className="setting-line">
        <button
          type="button"
          className="channel-name"
          aria-expanded={expanded}
          onClick={() => set(!expanded)}
        >
          <span className="channel-icon">
            <Terminal />
          </span>
          <span>
            <b>{p.name}</b>
            <small>
              {p.supports_reference_image ? '最多 ' + p.max_reference_images + ' 张参考图' : '仅文字生成'} ·{' '}
              {p.binary_name}
            </small>
          </span>
          <ChevronDown size={15} />
        </button>
        <span className={'tag ' + (state === '已登录' ? 'success' : '')}>{state}</span>
        <Switch
          label={'启用 ' + p.binary_name}
          checked={p.enabled}
          disabled={busy || (!ready && !p.enabled)}
          onChange={() => save('toggle')}
        />
      </div>
      <div className="channel-status">
        <p>
          {p.detected ? '已检测到工具' : '未检测到工具'} ·{' '}
          {p.account_label || (p.logged_in ? '已登录' : '未确认登录')}
        </p>
        <button
          className="text-action"
          onClick={() => save('detect')}
          aria-label={'检测 ' + p.binary_name}
          disabled={busy}
        >
          <RefreshCw size={13} className={busy ? 'spin' : ''} />
          重新检测
        </button>
      </div>
      {ready && (
        <div className="channel-history">
          <small>最近成功　{p.last_success ? formatTime(p.last_success, true) : '暂无成功收图记录'}</small>
          <small>当前额度　未知</small>
          {p.last_failure && (!p.last_success || p.last_failure > p.last_success) && (
            <small>
              {formatTime(p.last_failure, true)} ·{' '}
              {{
                CLI_RATE_LIMITED: '最近一次遇到限额或限流',
                CLI_NOT_LOGGED_IN: '上次生成时需要登录',
                CLI_CONNECTION_FAILED: '最近一次连接未完成',
                CLI_TOOL_UNAVAILABLE: '上次调用时工具不支持生图',
              }[p.last_failure_code || ''] || '最近一次未收图'}
            </small>
          )}
          {p.enabled && p.logged_in && p.detected && !mock && (
            <button
              type="button"
              className="text-action"
              onClick={() =>
                protectSettings(() => {
                  go('create', {}, true)
                  setDraft(STREAM, { ...loadDraft(STREAM, FREE), model: p.model_id }, true)
                })
              }
            >
              去创作台试用 · 提交会耗额度
            </button>
          )}
        </div>
      )}
      {expanded && (
        <div className="setting-stack">
          <p>
            {p.status_message}
            {!ready && ' 当前服务只支持检测此工具。'}
          </p>
          {p.resolved_path && <code>{p.resolved_path}</code>}
          <Labeled
            title="自定义可执行文件路径"
            extra={
              <button type="button" className="text-action" onClick={() => setPath('')}>
                恢复自动查找
              </button>
            }
          >
            <input
              aria-label={'路径 ' + p.binary_name}
              value={path ?? p.custom_binary_path}
              maxLength={4096}
              disabled={busy}
              placeholder={'填写 ' + p.binary_name + ' 的绝对路径，留空自动查找'}
              onChange={(e) => setPath(e.target.value)}
            />
          </Labeled>
          <button
            type="button"
            className="btn small"
            disabled={busy || path == null || path.trim() === p.custom_binary_path}
            onClick={() => save('save')}
          >
            保存路径并检测
          </button>
        </div>
      )}
    </section>
  )
}
export default function CLI() {
  const providers = useProviders()
  const health = useHealth()
  const missing = health.data?.mode === 'mock'
  const settings = useSettings()
  return (
    <div className="setting-stack">
      <Result query={settings}>
        {(data) => (
          <div className="mode-summary">
            <span className={'dot' + (data.mock_mode ? ' muted' : '')} />
            <b>{data.mock_mode ? '模拟生图' : missing ? '暂无真实渠道' : '真实生图'}</b>
            <span>
              {data.mock_mode
                ? '只生成预览，不消耗生图额度。'
                : missing
                  ? '已关闭模拟开关，当前尚无可用的真实渠道。'
                  : '工作流与本机模型按各自渠道执行，提交前请核对模型与张数。'}
            </span>
          </div>
        )}
      </Result>
      <Result query={providers}>
        {(rows) => rows.map((row) => <Channel provider={row} key={row.id} />)}
      </Result>
    </div>
  )
}
