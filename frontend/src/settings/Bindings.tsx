import { useUnsavedSettings, protectSettings } from '../core/session'
import { useEffect, useState } from 'react'
import { Plus, RotateCcw, X, PenLine, Trash2, ClipboardList } from 'lucide-react'
import { api } from '../api'
import type { ExecutionMode, Template } from '../types'
import { cache, refresh, useModels, useProviders, useTemplates } from '../core/cache'
import { notify, setSession, open, useSession } from '../core/session'
import { engineNames, read, write } from '../core/util'
import { IconButton, Labeled, Picture, Select, useJob } from '../ui/common'
import {
  workflows,
  workflow,
  workflowCover,
  workflowName,
  branchNames,
  primaryCode,
} from '../studio/workflows'
import { Result, SaveLine } from './Shared'
import { binding, isHub, keysFor, rowsFor, type Mapping } from './binding'

import WorkflowEditor from './WorkflowEditor'
import { emptySpec, fieldTypes, type WorkflowSpec } from './workflowSpec'
import './workflow.css'

const modes = (Object.keys(engineNames) as ExecutionMode[])
  .filter((mode) => mode !== 'comfyui')
  .map((value) => ({
    value,
    label: engineNames[value],
  }))
const memory = (id: string) => 'astra.builtin.' + id
function MappingEditor({
  template,
  rows,
  set,
}: {
  template: Template
  rows: Mapping[]
  set: (rows: Mapping[]) => void
}) {
  const fields = keysFor(template)
  const next = fields.find((key) => !rows.some((r) => r.field === key))
  function update(index: number, patch: Partial<Mapping>) {
    set(rows.map((row, i) => (i === index ? { ...row, ...patch } : row)))
  }
  return (
    <div className="mappings">
      <div className="between">
        <strong>字段映射</strong>
        <button
          type="button"
          className="text-action"
          onClick={() => set([...rows, { field: next || '', nodeId: '', fieldName: '' }])}
        >
          <Plus size={15} />
          添加映射
        </button>
      </div>
      <datalist id="field-keys">
        {fields.map((field) => (
          <option value={field} key={field} />
        ))}
      </datalist>
      {!!rows.length && (
        <div className="mapping-head">
          <small>表单字段</small>
          <small>节点 ID</small>
          <small>节点字段</small>
        </div>
      )}
      {rows.map((row, i) => (
        <div className="mapping-line" key={i}>
          <input
            aria-label={'表单字段 ' + (i + 1)}
            list="field-keys"
            maxLength={256}
            value={row.field}
            onChange={(e) => update(i, { field: e.target.value })}
          />
          <input
            aria-label={'节点 ID ' + (i + 1)}
            maxLength={256}
            value={row.nodeId}
            placeholder="12"
            onChange={(e) => update(i, { nodeId: e.target.value })}
          />
          <input
            aria-label={'节点字段 ' + (i + 1)}
            maxLength={256}
            value={row.fieldName}
            placeholder="text"
            onChange={(e) => update(i, { fieldName: e.target.value })}
          />
          <IconButton label={'移除映射 ' + (i + 1)} onClick={() => set(rows.filter((_, n) => i !== n))}>
            <X size={15} />
          </IconButton>
        </div>
      ))}
    </div>
  )
}
function ChannelPicker({
  mode,
  value,
  set,
}: {
  mode: ExecutionMode
  value: string
  set: (id: string) => void
}) {
  const models = useModels(),
    providers = useProviders()
  const cli = mode === 'local_cli'
  const options = cli
    ? (providers.data?.map((p) => ({
        value: p.model_id,
        label: p.name,
        note: p.status_message,
        disabled: p.implementation_status !== 'ready',
      })) ?? [])
    : (models.data
        ?.filter((m) => m.provider_type !== 'local_cli')
        .map((m) => ({
          value: m.id,
          label: m.name,
          note: !m.is_configured ? '尚未配置' : !m.enabled ? '已关闭自动选择' : m.model_name,
          disabled: false,
        })) ?? [])
  if (value && !options.some((o) => o.value === value))
    options.push({ label: value, value, note: '原渠道不可用', disabled: true })
  return (
    <Labeled title={cli ? '本机 CLI' : '生图模型'}>
      <Select
        label="绑定模型"
        options={options}
        value={value}
        onChange={set}
        placeholder={options.length ? '选择渠道' : '暂无渠道'}
      />
    </Labeled>
  )
}
function BindingForm({ template: t }: { template: Template }) {
  const [mode, setMode] = useState(t.execution_mode)
  const [id, setId] = useState(t.runninghub_id || '')
  const [rows, setRows] = useState(() => rowsFor(t))
  const { busy, run } = useJob()
  const original = t.workflow_ids[primaryCode[t.id]] || read<string>(memory(t.id), '')
  const builtin = !!original && mode === 'runninghub_workflow' && id.trim() === original && !rows.length
  const dirty =
    mode !== t.execution_mode ||
    id !== (t.runninghub_id || '') ||
    JSON.stringify(rows) !== JSON.stringify(rowsFor(t))
  useUnsavedSettings(dirty)
  function restore() {
    setMode('runninghub_workflow')
    setRows([])
    setId(original)
  }
  const save = () =>
    run(async () => {
      const result = await api.bind(t.id, binding(mode, id, rows))
      cache.setQueryData<Template[]>(['templates'], (old) =>
        old?.map((t) => (t.id === result.id ? result : t)),
      )
      // The generic and built-in schemas use different option sets. Carry across
      // text and images, leave branch-specific parameters to the new schema.
      if (result.builtin_routing !== t.builtin_routing) {
        setSession((state) => {
          function migrate(drafts: typeof state.drafts) {
            const entries = Object.entries(drafts).map(([key, draft]) => {
              if (draft.template !== t.id) return [key, draft]
              const values = Object.fromEntries(
                result.ui_schema.fields
                  .filter((f) => f.key === 'prompt' || f.type === 'image')
                  .map((f) => [f.key, draft.values[f.key]]),
              )
              return [key, { ...draft, values, label: undefined }]
            })
            return Object.fromEntries(entries)
          }
          return { drafts: migrate(state.drafts), preserved: migrate(state.preserved) }
        })
      }
      refresh('templates')
      notify(
        result.builtin_routing
          ? '已启用内置分支'
          : builtin
            ? '当前 ID 未匹配服务端内置分支，请核对配置。'
            : '已保存工作流绑定',
        builtin && !result.builtin_routing,
      )
    })
  return (
    <form
      className="setting-stack"
      onSubmit={(e) => {
        e.preventDefault()
        void save()
      }}
    >
      <fieldset className="setting-block" disabled={busy}>
        <div className="between">
          <h3>{workflowName(t.id, [t])}</h3>
          {original && !builtin && (
            <button type="button" className="text-action" onClick={restore}>
              <RotateCcw size={14} />
              填入内置配置
            </button>
          )}
        </div>
        <Labeled title="执行渠道">
          <Select
            label="执行渠道"
            options={modes}
            value={mode}
            onChange={(value) => {
              setMode(value)
              setId(
                value === t.execution_mode
                  ? t.runninghub_id || ''
                  : isHub(value) && isHub(mode) && !builtin
                    ? id
                    : '',
              )
              setRows(value === t.execution_mode ? rowsFor(t) : isHub(value) && isHub(mode) ? rows : [])
            }}
          />
        </Labeled>
        {isHub(mode) ? (
          <>
            <Labeled title={mode === 'runninghub_webapp' ? '应用 ID' : '主工作流 ID'}>
              <input
                maxLength={256}
                aria-label="RunningHub ID"
                value={id}
                onChange={(e) => setId(e.target.value)}
                placeholder="填写已部署的 ID"
                required
              />
            </Labeled>
            {builtin ? (
              <div className="setting-note">
                {t.builtin_routing
                  ? '内置路由会根据表单自动选择分支。'
                  : '保存后将由服务端核对内置主工作流 ID。'}
                {Object.entries(t.workflow_ids).map(([code, value]) => (
                  <div className="branch-row" key={code}>
                    <b>
                      {code} · {branchNames[code]}
                    </b>
                    <code>{value.startsWith('YOUR_') ? '待配置真实 ID' : value}</code>
                  </div>
                ))}
                <p>分支 ID 由服务端配置。更换主 ID 或添加映射后，将切换为自定义单条工作流。</p>
              </div>
            ) : (
              <p>
                请为自定义渠道实际使用的输入填写节点映射。将主工作流 ID
                设回服务器登记值并清空映射，可恢复内置分支。
              </p>
            )}
            <MappingEditor template={t} rows={rows} set={setRows} />
          </>
        ) : mode === 'mock' ? (
          <p>此工作流默认使用模拟结果。</p>
        ) : (
          <ChannelPicker mode={mode} value={id} set={setId} />
        )}
      </fieldset>
      <SaveLine busy={busy} disabled={!dirty || (mode !== 'mock' && !id.trim())} label="保存绑定">
        {dirty && <small>切换表单时，草稿保留描述和兼容的图片。</small>}
      </SaveLine>
    </form>
  )
}
function Published({ item }: { item: Template }) {
  return (
    <section className="setting-block wf-published">
      <div className="between wf-toolbar">
        <h3>{item.name}</h3>
        <small>{engineNames[item.execution_mode]}</small>
      </div>
      {item.description && <p>{item.description}</p>}
      <div className="row">
        <ClipboardList size={16} />
        已开放 {item.ui_schema.fields.length} 项参数
      </div>
      <div className="wf-params">
        {item.ui_schema.fields.map((f) => (
          <div className="wf-summary" key={f.key}>
            <span className="wf-title">
              <strong>
                {f.label} {f.required ? '*' : ''}
              </strong>
              <small>
                #{item.field_mappings[f.key]?.nodeId} · {item.field_mappings[f.key]?.fieldName}
              </small>
            </span>
            <small className="ellipsis wf-default">
              {typeof f.default === 'boolean' ? (f.default ? '开启' : '关闭') : String(f.default ?? '')}
            </small>
            <span className="wf-kind">{fieldTypes[f.type]}</span>
          </div>
        ))}
      </div>
    </section>
  )
}

export default function Bindings() {
  const templates = useTemplates()
  const admin = useSession((s) => s.role === 'admin')
  const [selected, set] = useState('')
  const [editor, edit] = useState<{ initial: WorkflowSpec; template?: Template }>()
  const { busy, run } = useJob()
  useEffect(() => {
    for (const t of templates.data ?? []) {
      if (t.builtin_routing && t.runninghub_id)
        write(memory(t.id), t.workflow_ids[primaryCode[t.id]] || t.runninghub_id)
    }
  }, [templates.data])
  useEffect(() => {
    document.querySelector('.settings-view')?.scrollTo({ top: 0 })
  }, [editor])
  function refreshList(t?: Template, remove?: string) {
    cache.setQueryData<Template[]>(['templates'], (old = []) => {
      if (remove) return old.filter((x) => x.id !== remove)
      if (!t) return old
      return old.some((x) => x.id === t.id) ? old.map((x) => (x.id === t.id ? t : x)) : [...old, t]
    })
    refresh('templates', 'health')
    set(t?.id || '')
    edit(undefined)
  }
  function restore(key: string, current?: Template) {
    protectSettings(() =>
      open({
        kind: 'confirm',
        title: '恢复「' + workflow(key)?.name + '」？',
        message: '将恢复系统预设的名称、参数和分支。当前自定义配置会被替换，已生成图片和画布保留。',
        action: '恢复内置工作流',
        confirm: async () => {
          const saved = await api.restoreWorkflow(key, current?.revision)
          refreshList(saved)
          notify('已恢复内置工作流')
        },
      }),
    )
  }
  function remove(t: Template) {
    protectSettings(() =>
      open({
        kind: 'confirm',
        title: '删除「' + workflowName(t.id, [t]) + '」？',
        message:
          '创作台和画布将移除此入口，依赖它的模板将无法按原流程生成。已有作品、任务和画布保留。' +
          (workflow(t.id) ? '可恢复系统内置版本。' : '自定义节点配置无法恢复。'),
        action: '删除工作流',
        confirm: async () => {
          await api.removeWorkflow(t)
          refreshList(undefined, t.id)
          notify('已移除工作流，历史作品已保留。')
        },
      }),
    )
  }
  if (admin && editor)
    return (
      <WorkflowEditor
        {...editor}
        cancel={() => edit(undefined)}
        done={(t) => {
          refreshList(t)
          notify('「' + workflowName(t.id, [t]) + '」已保存，可在创作台和画布使用。')
        }}
      />
    )
  return (
    <Result query={templates}>
      {(list) => {
        const current = list.find((t) => t.id === selected) ?? list[0]
        const missing = workflows.filter((w) => !list.some((t) => t.id === w.id))
        return (
          <div className="setting-stack">
            {admin && (
              <div className="between wf-toolbar">
                <span className="wf-count">{list.length} 个工作流</span>
                <span className="fill" />
                <button
                  type="button"
                  className="btn dark"
                  disabled={busy}
                  onClick={() => protectSettings(() => edit({ initial: emptySpec() }))}
                >
                  <Plus size={16} />
                  新增工作流
                </button>
              </div>
            )}
            {admin && !!missing.length && (
              <div className="wf-restore">
                <small>已移除的内置工具</small>
                {missing.map((w) => (
                  <button type="button" className="text-action" key={w.id} onClick={() => restore(w.id)}>
                    <RotateCcw size={14} />
                    恢复{w.name}
                  </button>
                ))}
              </div>
            )}
            {list.length > 0 && (
              <div className="binding-choices">
                {list.map((t) => (
                  <button
                    key={t.id}
                    aria-pressed={current?.id === t.id}
                    disabled={busy}
                    onClick={() => {
                      if (current.id !== t.id) protectSettings(() => set(t.id))
                    }}
                  >
                    <Picture url={workflowCover(t)} alt="" />
                    <strong className="ellipsis" title={workflowName(t.id, list)}>
                      {workflowName(t.id, list)}
                    </strong>
                    <small>{t.builtin_routing ? '内置路由' : engineNames[t.execution_mode]}</small>
                  </button>
                ))}
              </div>
            )}
            {!current ? (
              <p className="wf-empty">
                还没有工作流。{admin ? '可新增工作流或恢复内置工具。' : '请联系管理员添加。'}
              </p>
            ) : (
              <>
                {admin && (
                  <div className="wf-manage">
                    <button
                      type="button"
                      className="btn small"
                      disabled={busy}
                      onClick={() =>
                        protectSettings(
                          () =>
                            void run(async () => {
                              const initial = await api.workflow(current.id)
                              edit({ initial, template: current })
                            }),
                        )
                      }
                    >
                      <PenLine size={14} />
                      编辑工作流
                    </button>
                    {workflow(current.id) && ((current.revision ?? 1) > 1 || !current.builtin_routing) && (
                      <button
                        type="button"
                        className="text-action"
                        onClick={() => restore(current.id, current)}
                      >
                        <RotateCcw size={14} />
                        恢复内置
                      </button>
                    )}
                    <span className="fill" />
                    <button
                      type="button"
                      className="text-action wf-remove"
                      disabled={busy}
                      onClick={() => remove(current)}
                    >
                      <Trash2 size={14} />
                      删除
                    </button>
                  </div>
                )}
                {current.custom_form ? (
                  <Published item={current} />
                ) : (
                  <BindingForm key={current.id + ':' + current.revision} template={current} />
                )}
              </>
            )}
          </div>
        )
      }}
    </Result>
  )
}
