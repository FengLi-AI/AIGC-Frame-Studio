import { useState } from 'react'
import { ArrowDown, ArrowUp, ChevronDown, ChevronUp, EyeOff, ImagePlus, Plus, Trash2 } from 'lucide-react'
import type { UiField } from '../types'
import { IconButton, Labeled, Select } from '../ui/common'
import { Switch } from './Shared'
import { Field } from '../studio/Controls'
import { fieldTypes, newField, setControl, type FlowField } from './workflowSpec'

const types = Object.entries(fieldTypes).map(([value, label]) => ({ value: value as UiField['type'], label }))
const picture = (f: UiField) => f.type === 'image' || f.type === 'mask'
const shown = (v: unknown) => (v === true ? '开启' : v === false ? '关闭' : String(v ?? ''))

function EditField({
  field: f,
  other,
  change,
}: {
  field: FlowField
  other: FlowField[]
  change: (field: FlowField) => void
}) {
  const patch = (v: Partial<FlowField>) => change({ ...f, ...v })
  const numeric = f.type === 'number' || f.type === 'slider'
  const options =
    f.options
      ?.map((v, i) => ({
        label: f.option_labels?.[v] || v,
        value: v,
        disabled: !v || f.options!.indexOf(v) !== i,
      }))
      .filter((o) => !o.disabled) || []
  return (
    <div className="wf-expanded">
      <div className="wf-grid">
        <Labeled title="显示名称">
          <input
            aria-label="显示名称"
            maxLength={60}
            value={f.label}
            onChange={(e) => patch({ label: e.target.value })}
          />
        </Labeled>
        <Labeled title="控件类型">
          <Select
            label="控件类型"
            value={f.type}
            options={types}
            onChange={(v) => change(setControl(f, v, other))}
          />
        </Labeled>
      </div>
      <div className="wf-grid three">
        <Labeled title="节点 ID">
          <input
            aria-label="节点 ID"
            value={f.nodeId}
            placeholder="6"
            onChange={(e) => patch({ nodeId: e.target.value })}
          />
        </Labeled>
        <Labeled title="节点输入名">
          <input
            aria-label="节点输入名"
            value={f.fieldName}
            placeholder="text"
            onChange={(e) => patch({ fieldName: e.target.value })}
          />
        </Labeled>
        <Labeled title="字段标识">
          <input
            aria-label="字段标识"
            value={f.key}
            maxLength={64}
            onChange={(e) => patch({ key: e.target.value })}
          />
        </Labeled>
      </div>
      {picture(f) ? (
        <small>
          第一张原图使用 base_image_asset_id，参考图使用 style_image_asset_id。更多图片标识以 _asset_id 结尾。
        </small>
      ) : ['text', 'textarea'].includes(f.type) ? (
        <small>标识填 prompt 时使用主提示词输入框，可直接优化。其他标识显示在参数区。</small>
      ) : null}
      {numeric && (
        <div className="wf-grid three">
          {(['min', 'max', 'step'] as const).map((k, i) => {
            const label = ['最小值', '最大值', '步长'][i]
            return (
              <Labeled key={k} title={label}>
                <input
                  type="number"
                  step="any"
                  aria-label={label}
                  value={f[k] ?? ''}
                  onChange={(e) => patch({ [k]: e.target.value === '' ? undefined : e.target.valueAsNumber })}
                />
              </Labeled>
            )
          })}
        </div>
      )}
      {f.type === 'select' && (
        <Labeled title="可选值 · 每行一项">
          <textarea
            aria-label="可选值"
            rows={3}
            placeholder={'euler\ndpmpp_2m'}
            value={f.options?.join('\n') || ''}
            onChange={(e) => patch({ options: e.target.value.split('\n'), option_labels: undefined })}
          />
        </Labeled>
      )}
      {!picture(f) && (
        <Labeled title={f.visible ? '默认值' : '固定值'}>
          {f.type === 'select' ? (
            <Select
              label="默认值"
              value={String(f.default ?? '')}
              options={options}
              placeholder="从可选值中指定默认项"
              onChange={(v) => patch({ default: v })}
            />
          ) : f.type === 'toggle' ? (
            <Switch label="默认值" checked={f.default === true} onChange={(v) => patch({ default: v })} />
          ) : f.type === 'textarea' ? (
            <textarea
              aria-label="默认值"
              rows={3}
              value={shown(f.default)}
              onChange={(e) => patch({ default: e.target.value })}
              placeholder="留空，由设计师填写"
            />
          ) : (
            <input
              type={numeric ? 'number' : 'text'}
              aria-label="默认值"
              step="any"
              value={shown(f.default)}
              onChange={(e) =>
                patch({
                  default: numeric
                    ? e.target.value === ''
                      ? undefined
                      : e.target.valueAsNumber
                    : e.target.value,
                })
              }
            />
          )}
        </Labeled>
      )}
      <div className="wf-access">
        {!picture(f) && (
          <div className="row">
            <Switch label="允许设计师调整" checked={f.visible} onChange={(visible) => patch({ visible })} />
            <span>允许设计师调整</span>
          </div>
        )}
        {f.visible ? (
          <div className="row">
            <Switch label="必填" checked={!!f.required} onChange={(required) => patch({ required })} />
            <span>必填</span>
          </div>
        ) : (
          <small>不显示在表单内，每次提交沿用固定值。</small>
        )}
      </div>
    </div>
  )
}

export function WorkflowFields({
  fields,
  change,
  preview,
}: {
  fields: FlowField[]
  change: (fields: FlowField[]) => void
  preview: boolean
}) {
  const [current, select] = useState(-1)
  function move(i: number, d: number) {
    const next = [...fields]
    const [f] = next.splice(i, 1)
    next.splice(i + d, 0, f)
    change(next)
    select(i + d)
  }
  if (preview) return <Preview key={JSON.stringify(fields)} fields={fields.filter((f) => f.visible)} />
  return (
    <>
      <div className="wf-params">
        {fields.map((f, i) => (
          <div className="wf-param" key={i} data-current={i === current}>
            <div className="wf-summary">
              <button
                className="wf-toggle"
                type="button"
                aria-expanded={i === current}
                onClick={() => select(i === current ? -1 : i)}
              >
                <span className="wf-index">{String(i + 1).padStart(2, '0')}</span>
                <span className="wf-title">
                  <strong className="ellipsis">
                    {f.label || '未命名参数'} {f.visible && f.required ? '*' : ''}
                  </strong>
                  <small className="ellipsis">
                    {f.nodeId && f.fieldName ? '#' + f.nodeId + ' · ' + f.fieldName : '待关联节点'}
                  </small>
                </span>
                <small className="wf-default ellipsis">{shown(f.default)}</small>
                <span className="wf-kind">
                  {!f.visible && <EyeOff size={13} />}
                  {f.visible ? fieldTypes[f.type] : '固定值'}
                </span>
                {i === current ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
              </button>
              <div className="wf-order">
                <IconButton label={'上移' + f.label} disabled={!i} onClick={() => move(i, -1)}>
                  <ArrowUp size={15} />
                </IconButton>
                <IconButton
                  label={'下移' + f.label}
                  disabled={i === fields.length - 1}
                  onClick={() => move(i, 1)}
                >
                  <ArrowDown size={15} />
                </IconButton>
                <IconButton
                  label={'移除' + f.label}
                  onClick={() => {
                    change(fields.filter((_, n) => n !== i))
                    select(-1)
                  }}
                >
                  <Trash2 size={15} />
                </IconButton>
              </div>
            </div>
            {i === current && (
              <EditField
                field={f}
                other={fields.filter((_, n) => n !== i)}
                change={(x) => change(fields.map((item, n) => (n === i ? x : item)))}
              />
            )}
          </div>
        ))}
      </div>
      {!fields.length && <p className="wf-empty">在上方选择节点输入，或手动添加一个参数。</p>}
      <button
        type="button"
        className="btn small"
        disabled={fields.length >= 64}
        onClick={() => {
          select(fields.length)
          change([...fields, newField(fields)])
        }}
      >
        <Plus size={15} />
        手动添加参数
      </button>
    </>
  )
}
function Preview({ fields }: { fields: FlowField[] }) {
  const [draft, set] = useState<Record<string, unknown>>({})
  return (
    <div className="wf-preview">
      <small>
        {fields.length ? '可试调参数。预览不会保存，也不会执行工作流。' : '还没有对设计师开放的参数。'}
      </small>
      {fields.map((f, i) =>
        picture(f) ? (
          <span key={i} className="wf-image-demo">
            <ImagePlus size={18} />
            {f.label}
            {f.required ? ' *' : ''}
          </span>
        ) : (
          <Field
            key={i}
            free={false}
            field={f}
            value={draft[i] ?? f.default}
            change={(v) => set({ ...draft, [i]: v })}
          />
        ),
      )}
    </div>
  )
}
