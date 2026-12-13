import { useState } from 'react'
import {
  Aperture,
  Cpu,
  Minus,
  Plus,
  SlidersHorizontal,
  Terminal,
  Proportions,
  Layers2,
  Scan,
  ChevronDown,
} from 'lucide-react'
import type { ModelEndpoint, UiField } from '../types'
import { Labeled, Popup, Segments, Select } from '../ui/common'
import { ratioOf } from '../core/util'
import { maskCapable, raw } from './form'

export function ModelSelect({
  models,
  value,
  onChange,
  mask,
  mock,
  bound,
  short = false,
}: {
  models: ModelEndpoint[]
  value: string
  onChange: (v: string) => void
  mask: boolean
  mock: boolean
  bound?: string
  short?: boolean
}) {
  const candidates = models.filter((m) => m.enabled || m.id === value)
  const options = [
    {
      value: '',
      label: bound ? '跟随工作流' : '自动路由',
      icon: <Aperture size={18} />,
      note: bound || '优先使用可用的本机渠道',
    },
    ...candidates.map((m) => ({
      value: m.id,
      label:
        short && m.provider_type === 'local_cli'
          ? m.id === 'cli_codex'
            ? '本机 GPT'
            : m.id === 'cli_antigravity'
              ? '本机 Gemini'
              : m.name
          : m.name,
      note: !m.enabled
        ? '已停用'
        : !m.is_configured
          ? '尚未配置'
          : m.provider_type === 'local_cli'
            ? short
              ? m.name + ' · 已登录'
              : '本机 · 已登录'
            : m.supports_reference_image
              ? '支持参考图'
              : '仅文字',
      disabled: !mock && (!m.enabled || !m.is_configured || (mask && !maskCapable(m))),
      icon: m.provider_type === 'local_cli' ? <Terminal size={17} /> : <Cpu size={17} />,
    })),
  ]
  return (
    <Labeled title="生成模型">
      <Select
        label="选择生成模型"
        className="model-select"
        options={options}
        value={value}
        placeholder={value + ' · 不可用'}
        onChange={onChange}
      />
    </Labeled>
  )
}
function CustomRatio({
  value,
  onChange,
  hide,
}: {
  value: string
  onChange: (value: string) => void
  hide: () => void
}) {
  const [a, b] = value.split(':')
  const [w, setW] = useState(a)
  const [h, setH] = useState(b)
  const valid = [w, h].every((n) => /^[1-9]\d{0,3}$/.test(n))
  function apply() {
    if (valid) {
      onChange(w + ':' + h)
      hide()
    }
  }
  return (
    <div
      className="custom-ratio"
      onKeyDown={(e) => {
        if (e.key === 'Enter') {
          e.preventDefault()
          apply()
        }
      }}
    >
      <strong>自定义比例</strong>
      <div className="row">
        <input
          type="number"
          aria-label="比例宽度"
          value={w}
          min={1}
          max={9999}
          onChange={(e) => setW(e.target.value)}
        />
        <span>∶</span>
        <input
          type="number"
          aria-label="比例高度"
          value={h}
          min={1}
          max={9999}
          onChange={(e) => setH(e.target.value)}
        />
        <button type="button" className="btn primary small" disabled={!valid} onClick={apply}>
          应用
        </button>
      </div>
    </div>
  )
}
function Ratio({
  value,
  options,
  onChange,
  custom,
}: {
  value: string
  options: string[]
  onChange: (v: string) => void
  custom: boolean
}) {
  const unknown = !options.includes(value)
  return (
    <div className="ratios">
      {options.map((key) => {
        const ratio = ratioOf(key)
        return (
          <button type="button" key={key} aria-pressed={value === key} onClick={() => onChange(key)}>
            <span style={{ width: Math.min(20, 18 * ratio), height: Math.min(18, 20 / ratio) }} />
            {key}
          </button>
        )
      })}
      {custom && (
        <Popup
          label="自定义画幅"
          className={unknown ? 'custom selected' : 'custom'}
          align="right"
          trigger={
            <>
              <SlidersHorizontal size={17} />
              {unknown ? value : '自定'}
            </>
          }
        >
          {(hide) => <CustomRatio value={value} onChange={onChange} hide={hide} />}
        </Popup>
      )}
    </div>
  )
}
export function Field({
  field: f,
  value,
  change,
  free,
}: {
  field: UiField
  value: unknown
  change: (v: string | number | boolean) => void
  free: boolean
}) {
  const options = f.options?.map((v) => ({ value: v, label: f.option_labels?.[v] ?? v })) ?? []
  const current = raw(value),
    n = Number(value)
  const step = f.step ?? 1
  if (f.type === 'toggle')
    return (
      <Labeled title={f.label}>
        <button
          type="button"
          className="switch"
          role="switch"
          aria-label={f.label}
          aria-checked={value === true}
          onClick={() => change(!value)}
        >
          <span />
        </button>
      </Labeled>
    )
  if (f.key === 'batch_size')
    return (
      <Labeled title="生成张数" className="batch">
        <div className="stepper">
          <button
            type="button"
            aria-label="减少张数"
            disabled={n <= (f.min ?? 1)}
            onClick={() => change(n - step)}
          >
            <Minus size={15} />
          </button>
          <output>{current}</output>
          <button
            type="button"
            aria-label="增加张数"
            disabled={n >= (f.max ?? 4)}
            onClick={() => change(n + step)}
          >
            <Plus size={15} />
          </button>
        </div>
      </Labeled>
    )
  if (f.type === 'slider')
    return (
      <Labeled
        title={f.label}
        extra={<output className="numeric">{Number.isFinite(n) ? Number(n.toPrecision(10)) : f.min}</output>}
      >
        <input
          type="range"
          aria-label={f.label}
          min={f.min}
          max={f.max}
          step={step}
          value={Number.isFinite(n) ? n : f.min}
          onChange={(e) => change(e.target.valueAsNumber)}
        />
      </Labeled>
    )
  if (f.type === 'select')
    return (
      <Labeled title={f.key === 'aspect_ratio' ? '画幅比例' : f.label}>
        {f.key === 'aspect_ratio' ? (
          <Ratio value={current} options={f.options || []} onChange={change} custom={free} />
        ) : options.length < 4 && options.every((o) => o.label.length < 9) ? (
          <Segments options={options} label={f.label} value={current} onChange={change} />
        ) : (
          <Select label={f.label} options={options} value={current} onChange={change} />
        )}
      </Labeled>
    )
  return (
    <Labeled title={f.label}>
      {f.type === 'textarea' ? (
        <textarea aria-label={f.label} value={current} onChange={(e) => change(e.target.value)} />
      ) : (
        <input
          aria-label={f.label}
          type={f.type === 'number' ? 'number' : 'text'}
          value={current}
          step={step}
          min={f.min}
          max={f.max}
          onChange={(e) =>
            change(f.type === 'number' && e.target.value !== '' ? e.target.valueAsNumber : e.target.value)
          }
        />
      )}
    </Labeled>
  )
}

export function InlineField({ field: f, value, change, free }: Parameters<typeof Field>[0]) {
  const [custom, setCustom] = useState(false)
  const key = f.key
  const Icon =
    key === 'aspect_ratio'
      ? Proportions
      : key === 'batch_size'
        ? Layers2
        : key === 'resolution' || key === 'new_resolution'
          ? Scan
          : SlidersHorizontal
  const label = key === 'batch_size' ? '生成张数' : key === 'aspect_ratio' ? '画幅比例' : f.label
  const current =
    key === 'batch_size'
      ? String(value) + ' 张'
      : key === 'new_resolution'
        ? Number(value) === 2048
          ? '2K'
          : '4K'
        : key === 'mode' && value === 'upscale'
          ? '高清放大'
          : (f.option_labels?.[raw(value)] ??
            (f.type === 'slider' ? f.label + ' ' + Number(value).toFixed(2) : raw(value)))
  if (f.type === 'textarea' || f.type === 'text') return <Field {...{ field: f, value, change, free }} />
  return (
    <Popup
      className={'control-pill control-' + key}
      panelClass={'control-options option-' + key}
      label={label}
      trigger={
        <>
          <Icon size={15} />
          <span className="ellipsis">{current}</span>
          <ChevronDown size={13} />
        </>
      }
    >
      {(hide) => {
        const choose = (v: string | number) => {
          change(v)
          hide()
          setCustom(false)
        }
        if (key === 'aspect_ratio')
          return (
            <>
              <div className="menu-label">画幅比例</div>
              <Ratio options={f.options ?? []} value={raw(value)} onChange={choose} custom={false} />
              {free &&
                (custom ? (
                  <CustomRatio value={raw(value)} hide={() => setCustom(false)} onChange={choose} />
                ) : (
                  <button type="button" className="menu-item" onClick={() => setCustom(true)}>
                    <SlidersHorizontal />
                    自定义画幅
                  </button>
                ))}
            </>
          )
        if (f.type === 'select')
          return (
            <>
              <div className="menu-label">{f.label}</div>
              {f.options?.map((o) => (
                <button key={o} className="menu-item" aria-pressed={o === value} onClick={() => choose(o)}>
                  {f.option_labels?.[o] ?? o}
                </button>
              ))}
            </>
          )
        return <Field field={f} value={value} free={free} change={change} />
      }}
    </Popup>
  )
}
