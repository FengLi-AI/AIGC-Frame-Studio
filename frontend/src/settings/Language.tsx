import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { RotateCcw, WandSparkles } from 'lucide-react'
import { api } from '../api'
import type { LlmConfig, PromptOptimizerConfig, PromptOptimizeResult } from '../types'
import { cache } from '../core/cache'
import { notify, open, useUnsavedSettings } from '../core/session'
import { Labeled, Segments, Select, useJob } from '../ui/common'
import { PromptText } from '../ui/Recipe'
import { Connection, OptionLine, Result, SaveLine, Secret, secretValue, Switch } from './Shared'

function LanguageForm({ data }: { data: LlmConfig }) {
  const [form, set] = useState(data)
  const [secret, setSecret] = useState<string>()
  const { busy, run } = useJob()
  const dirty = JSON.stringify(form) !== JSON.stringify(data) || secret !== undefined
  useUnsavedSettings(dirty)
  const save = () =>
    run(async () => {
      const { model_name, provider_type, supports_vision, timeout_seconds, base_url } = form
      const result = await api.saveLlm({
        provider_type,
        model_name: model_name.trim(),
        base_url,
        supports_vision,
        timeout_seconds,
        api_key: secretValue(secret),
      })
      set(result)
      setSecret(undefined)
      cache.setQueryData(['llm'], result)
      notify('通用大模型配置已保存')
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
          <h3>接入协议</h3>
          <span className={'tag ' + (data.is_configured ? 'success' : '')}>
            {data.is_configured ? '已配置' : '待配置'}
          </span>
        </div>
        <Segments
          label="接入协议"
          options={[
            { value: 'openai_chat', label: 'OpenAI Chat 兼容' },
            { value: 'gemini_native', label: 'Gemini 原生' },
          ]}
          value={form.provider_type}
          onChange={(provider_type) => set({ ...form, provider_type })}
        />
        <Labeled title="接口根地址">
          <input
            type="url"
            required
            maxLength={2048}
            aria-label="接口根地址"
            placeholder="https://api.example.com/v1"
            value={form.base_url}
            onChange={(e) => set({ ...form, base_url: e.target.value })}
          />
        </Labeled>
        <div className="field-pair">
          <Labeled title="模型名称">
            <input
              required
              maxLength={256}
              spellCheck={false}
              aria-label="模型名称"
              value={form.model_name}
              onChange={(e) => set({ ...form, model_name: e.target.value })}
            />
          </Labeled>
          <Labeled title="超时时间（秒）">
            <input
              type="number"
              required
              min={1}
              max={600}
              aria-label="超时时间"
              value={form.timeout_seconds || ''}
              onChange={(e) => set({ ...form, timeout_seconds: Number(e.target.value) })}
            />
          </Labeled>
        </div>
        <Secret mask={data.api_key} value={secret} onChange={setSecret} />
        <OptionLine title="支持视觉输入" note="开启后，优化提示词或归类作品时，后端可以将图片交给此模型。">
          <Switch
            label="支持视觉输入"
            checked={form.supports_vision}
            onChange={(supports_vision) => set({ ...form, supports_vision })}
          />
        </OptionLine>
        <Connection
          disabled={dirty}
          test={async () => {
            const result = await api.testLlm()
            if (!result.connected) throw new Error('模型未连接。')
            return result.model_name + ' · ' + result.latency_ms + ' ms'
          }}
        />
        <small>测试会发送一条简短的文本请求，可能产生用量。</small>
      </fieldset>
      <SaveLine busy={busy} disabled={!dirty || !form.model_name.trim()} />
    </form>
  )
}
export function Language() {
  const query = useQuery({ queryKey: ['llm'], queryFn: api.llm })
  return <Result query={query}>{(data) => <LanguageForm data={data} key={JSON.stringify(data)} />}</Result>
}
function OptimizerForm({ data }: { data: PromptOptimizerConfig }) {
  const [instruction, setInstruction] = useState(data.system_prompt)
  const [temp, setTemp] = useState(data.temperature)
  const [prompt, setPrompt] = useState('')
  const [engine, setEngine] = useState<'auto' | 'commercial_zh' | 'comfy_en'>('auto')
  const [test, setTest] = useState<PromptOptimizeResult>()
  const { busy, run } = useJob()
  const dirty = instruction !== data.system_prompt || temp !== data.temperature
  useUnsavedSettings(dirty)
  async function save(reset = false) {
    const result = await api.saveOptimizer(
      reset ? { reset_default: true } : { system_prompt: instruction.trim(), temperature: temp },
    )
    cache.setQueryData(['optimizer'], result)
    setInstruction(result.system_prompt)
    setTemp(result.temperature)
    setTest(undefined)
    notify(reset ? '已恢复默认指令和温度' : '优化师设置已更新')
  }
  const reset = () =>
    open({
      kind: 'confirm',
      title: '恢复默认配置？',
      message: '将立即覆盖现有系统指令和温度，未保存的更改也会丢失。',
      action: '恢复默认',
      confirm: () => save(true),
    })
  const tryPrompt = () =>
    run(async () => {
      setTest(undefined)
      setTest(
        await api.optimize({ override_system_prompt: instruction.trim(), prompt, target_engine: engine }),
      )
    })
  return (
    <form
      className="setting-stack"
      onSubmit={(e) => {
        e.preventDefault()
        void run(() => save())
      }}
    >
      <fieldset className="setting-block" disabled={busy}>
        <Labeled
          title="系统指令"
          extra={
            <button type="button" className="text-action" onClick={reset}>
              <RotateCcw size={14} />
              恢复默认
            </button>
          }
        >
          <textarea
            aria-label="系统指令"
            rows={9}
            required
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
          />
        </Labeled>
        <Labeled title="采样温度" extra={<span className="numeric">{temp.toFixed(2)}</span>}>
          <input
            type="range"
            aria-label="采样温度"
            min={0}
            max={2}
            step={0.05}
            value={temp}
            onChange={(e) => setTemp(Number(e.target.value))}
          />
          <div className="between">
            <small>0 更稳定</small>
            <small>2 更发散</small>
          </div>
        </Labeled>
      </fieldset>
      <fieldset className="setting-block" disabled={busy}>
        <Labeled
          title="试写提示词"
          extra={
            <Select
              label="试写目标"
              value={engine}
              onChange={setEngine}
              options={[
                { value: 'auto', label: '自动选择' },
                { value: 'commercial_zh', label: '中文模型' },
                { value: 'comfy_en', label: 'ComfyUI 英文' },
              ]}
            />
          }
        >
          <textarea
            aria-label="试写提示词"
            placeholder="例如，设计一个用竹材和纸构成的茶展入口"
            value={prompt}
            rows={3}
            onChange={(e) => setPrompt(e.target.value)}
          />
        </Labeled>
        <p>试写使用当前指令和已保存的温度。调用已配置的大模型可能产生用量。</p>
        <button
          type="button"
          className="btn"
          disabled={!prompt.trim() || !instruction.trim()}
          onClick={() => void tryPrompt()}
        >
          <WandSparkles size={15} />
          试写
        </button>
        {test && (
          <div className="trial-result">
            <small>
              {test.used_model === 'local_rule_fallback'
                ? '已回退到本地规则，本次无法验证系统指令'
                : test.used_model}{' '}
              · {test.applied_direction === 'graphic' ? '平面设计' : '空间设计'}
            </small>
            <PromptText prompt={test.optimized_prompt} title="上次试写" />
          </div>
        )}
      </fieldset>
      <SaveLine busy={busy} disabled={!dirty || !instruction.trim()} />
    </form>
  )
}
export function Optimizer() {
  const query = useQuery({ queryKey: ['optimizer'], queryFn: api.optimizer })
  return <Result query={query}>{(data) => <OptimizerForm data={data} />}</Result>
}
