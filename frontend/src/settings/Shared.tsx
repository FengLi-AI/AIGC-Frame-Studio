import { useState, type ReactNode } from 'react'
import { LoaderCircle, PlugZap } from 'lucide-react'
import { Failure, Labeled, Pending, useJob } from '../ui/common'
import { errorMessage } from '../core/util'

export function Result<T>({
  query,
  children,
}: {
  query: { data?: T; error: unknown; refetch: () => unknown }
  children: (value: T) => ReactNode
}) {
  return query.error ? (
    <Failure error={query.error} retry={query.refetch} />
  ) : query.data ? (
    children(query.data)
  ) : (
    <Pending />
  )
}
export function Switch({
  checked,
  label,
  onChange,
  disabled = false,
}: {
  checked: boolean
  label: string
  onChange: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      className="switch"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span />
    </button>
  )
}
export function OptionLine({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <div className="setting-line">
      <div>
        <strong>{title}</strong>
        {note && <p>{note}</p>}
      </div>
      {children}
    </div>
  )
}
export function Secret({
  mask,
  value,
  onChange,
  clearable = false,
}: {
  mask?: string
  value?: string
  onChange: (v?: string) => void
  clearable?: boolean
}) {
  const clearing = value === ''
  return (
    <Labeled
      title="API Key"
      extra={
        mask && clearable ? (
          <button type="button" className="text-action" onClick={() => onChange(clearing ? undefined : '')}>
            {clearing ? '取消清除' : '清除密钥'}
          </button>
        ) : undefined
      }
    >
      <input
        aria-label="API Key"
        type="password"
        maxLength={4096}
        autoComplete="new-password"
        spellCheck={false}
        disabled={clearing}
        placeholder={clearing ? '保存后清除当前密钥' : mask ? mask + '　留空沿用已保存的密钥' : '输入密钥'}
        value={value || ''}
        onChange={(e) => onChange(e.target.value || undefined)}
      />
    </Labeled>
  )
}
export function secretValue(value?: string) {
  if (value === '') return ''
  if (value?.includes('****')) throw new Error('请粘贴完整密钥，或留空沿用原值。')
  return value?.trim() || undefined
}
export function SaveLine({
  busy,
  disabled,
  children,
  label = '保存更改',
}: {
  busy: boolean
  disabled?: boolean
  children?: ReactNode
  label?: string
}) {
  return (
    <div className="save-line">
      {children}
      <span className="fill" />
      <button type="submit" disabled={busy || disabled} className="btn dark">
        {busy ? '正在保存…' : label}
      </button>
    </div>
  )
}
export function Connection({
  test,
  disabled,
  label = '测试连接',
}: {
  test: () => Promise<string>
  disabled?: boolean
  label?: string
}) {
  const [result, set] = useState<{ ok: boolean; message: string }>()
  const { busy, run } = useJob()
  return (
    <div className="connection">
      <button
        type="button"
        className="btn"
        disabled={disabled || busy}
        title={disabled ? '请先保存更改' : '使用已保存的配置测试'}
        onClick={() =>
          void run(
            async () => {
              set(undefined)
              const text = await test()
              set({ ok: true, message: text })
            },
            (e) => set({ ok: false, message: errorMessage(e) }),
          )
        }
      >
        {busy ? <LoaderCircle size={15} className="spin" /> : <PlugZap size={15} />}
        {busy ? '检测中…' : label}
      </button>
      {result && !disabled && (
        <small role="status" className={result.ok ? 'connected' : 'disconnected'}>
          {result.message}
        </small>
      )}
    </div>
  )
}
