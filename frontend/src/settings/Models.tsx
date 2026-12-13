import { useUnsavedSettings, protectSettings } from '../core/session'
import { useState } from 'react'
import { ChevronRight, Plus, Trash2 } from 'lucide-react'
import { api } from '../api'
import type { ModelEndpoint, ModelProviderType } from '../types'
import { cache, refresh, useModels } from '../core/cache'
import { open, notify } from '../core/session'
import { uid } from '../core/util'
import { Dialog, IconButton, Labeled, Select, useJob } from '../ui/common'
import { Connection, OptionLine, Result, SaveLine, Secret, Switch, secretValue } from './Shared'

const builtins = new Set(['nano_banana', 'seedream', 'gpt_image', 'flux_pro'])
const protocols: Record<Exclude<ModelProviderType, 'local_cli'>, string> = {
  openai_images: 'OpenAI Images',
  openai_chat_image: 'OpenAI Chat 图片',
  gemini_native: 'Gemini 原生',
}
type Protocol = keyof typeof protocols
type Model = Omit<ModelEndpoint, 'is_configured' | 'api_key' | 'provider_type'> & { provider_type: Protocol }
const initial = (): Model => ({
  id: uid('model'),
  name: '',
  provider_type: 'openai_images',
  base_url: '',
  model_name: '',
  enabled: true,
  supports_reference_image: true,
})
function fields(m: ModelEndpoint): Model {
  const { id, name, provider_type, model_name, base_url, enabled, supports_reference_image } = m
  if (provider_type === 'local_cli') throw new Error('请在本机 CLI 页面管理此渠道。')
  return { id, name, provider_type, model_name, base_url, enabled, supports_reference_image }
}
function update(model: ModelEndpoint) {
  cache.setQueryData<ModelEndpoint[]>(['models'], (old) =>
    old?.some((m) => m.id === model.id)
      ? old.map((m) => (m.id === model.id ? model : m))
      : [...(old ?? []), model],
  )
  refresh('models', 'health')
}
function ModelEditor({ endpoint, close }: { endpoint?: ModelEndpoint; close: () => void }) {
  const [form, set] = useState<Model>(() => (endpoint ? fields(endpoint) : initial()))
  const [secret, setSecret] = useState<string>()
  const { busy, run } = useJob()
  const dirty = !endpoint || JSON.stringify(form) !== JSON.stringify(fields(endpoint)) || secret !== undefined
  const changed =
    JSON.stringify(form) !== JSON.stringify(endpoint ? fields(endpoint) : { ...initial(), id: form.id }) ||
    secret !== undefined
  useUnsavedSettings(changed)
  const cancel = () => protectSettings(close)
  function save() {
    void run(async () => {
      const { id, ...values } = form
      if (!form.name.trim()) throw new Error('请填写渠道名称。')
      const model = await api.saveModel(id, { ...values, api_key: secretValue(secret) })
      update(model)
      notify('渠道已保存')
      close()
    })
  }
  return (
    <Dialog
      title={endpoint ? '编辑生图渠道' : '新建生图渠道'}
      onClose={cancel}
      busy={busy}
      className="model-dialog"
    >
      <form
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <fieldset className="dialog-content" disabled={busy}>
          <div className="field-pair">
            <Labeled title="展示名称">
              <input
                required
                aria-label="展示名称"
                value={form.name}
                maxLength={256}
                onChange={(e) => set({ ...form, name: e.target.value })}
                placeholder="团队生图渠道"
              />
            </Labeled>
            <Labeled title="协议类型">
              <Select
                label="协议类型"
                value={form.provider_type}
                options={(Object.keys(protocols) as Protocol[]).map((value) => ({
                  value,
                  label: protocols[value],
                }))}
                onChange={(provider_type) => set({ ...form, provider_type })}
              />
            </Labeled>
          </div>
          <Labeled title="接口根地址">
            <input
              type="url"
              maxLength={2048}
              aria-label="接口根地址"
              placeholder="https://api.example.com/v1"
              value={form.base_url}
              onChange={(e) => set({ ...form, base_url: e.target.value })}
            />
            <small>远程接口使用 HTTPS，本机服务可使用 HTTP。更换站点需填写新密钥或清除旧密钥。</small>
          </Labeled>
          <Labeled title="模型名称">
            <input
              aria-label="模型名称"
              spellCheck={false}
              maxLength={512}
              value={form.model_name}
              placeholder="填写服务方提供的模型标识"
              onChange={(e) => set({ ...form, model_name: e.target.value })}
            />
          </Labeled>
          <Secret mask={endpoint?.api_key} value={secret} onChange={setSecret} clearable />
          <OptionLine title="支持参考图">
            <Switch
              label="支持参考图"
              checked={form.supports_reference_image}
              onChange={(supports_reference_image) => set({ ...form, supports_reference_image })}
            />
          </OptionLine>
          <OptionLine title="启用渠道">
            <Switch
              label="启用渠道"
              checked={form.enabled}
              onChange={(enabled) => set({ ...form, enabled })}
            />
          </OptionLine>
          {endpoint && (
            <Connection
              disabled={dirty}
              test={async () => {
                const result = await api.testModel(endpoint.id)
                if (!result.connected) throw new Error(result.detail.message || '无法连接')
                return result.detail.message || '连接成功'
              }}
            />
          )}
        </fieldset>
        <SaveLine busy={busy} label="保存渠道" disabled={!dirty || !form.name.trim()}>
          <button type="button" disabled={busy} className="text-action" onClick={cancel}>
            取消
          </button>
        </SaveLine>
      </form>
    </Dialog>
  )
}
function Entry({ item }: { item: ModelEndpoint }) {
  const [editing, set] = useState(false)
  const { busy, run } = useJob()
  const builtin = builtins.has(item.id)
  const remove = () =>
    open({
      kind: 'confirm',
      title: '删除生图渠道？',
      message: '将删除「' + item.name + '」的配置。已有作品会保留，做同款时需要重新选择可用渠道。',
      action: '删除渠道',
      confirm: async () => {
        await api.deleteModel(item.id)
        refresh('models', 'health')
        notify('已删除渠道')
      },
    })
  return (
    <section className="setting-block model-row">
      <div className="setting-line">
        <button className="channel-name" onClick={() => set(true)}>
          <span className="channel-icon">{item.name.slice(0, 1)}</span>
          <span>
            <b>{item.name}</b>
            <small>{item.model_name || '未指定模型'}</small>
          </span>
        </button>
        <span className={'tag ' + (item.is_configured && item.enabled ? 'success' : '')}>
          {!item.enabled ? '已停用' : item.is_configured ? '已配置' : '待配置'}
        </span>
        <Switch
          label={'启用 ' + item.name}
          checked={item.enabled}
          disabled={busy}
          onChange={(enabled) => void run(async () => update(await api.saveModel(item.id, { enabled })))}
        />
      </div>
      <div className="channel-status">
        <p>
          {protocols[fields(item).provider_type]} ·{' '}
          {item.supports_reference_image ? '支持参考图' : '仅文字生成'}
          {builtin ? ' · 内置预设' : ''}
        </p>
        {!builtin && (
          <IconButton label={'删除 ' + item.name} onClick={remove}>
            <Trash2 size={15} />
          </IconButton>
        )}
        <button className="text-action" disabled={busy} onClick={() => set(true)}>
          配置与测试
          <ChevronRight size={15} />
        </button>
      </div>
      {editing && <ModelEditor endpoint={item} close={() => set(false)} />}
    </section>
  )
}
export default function Models() {
  const models = useModels()
  const [adding, set] = useState(false)
  return (
    <div className="setting-stack">
      <div className="between">
        <h3>模型渠道</h3>
        <button className="btn dark" onClick={() => set(true)}>
          <Plus size={15} />
          添加渠道
        </button>
      </div>
      <Result query={models}>
        {(items) =>
          items
            .filter((item) => item.provider_type !== 'local_cli')
            .map((item) => <Entry key={item.id} item={item} />)
        }
      </Result>
      {adding && <ModelEditor close={() => set(false)} />}
    </div>
  )
}
