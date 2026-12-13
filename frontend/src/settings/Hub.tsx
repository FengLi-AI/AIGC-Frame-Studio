import { useState } from 'react'
import { api } from '../api'
import type { SettingsInfo } from '../types'
import { cache, refresh, refreshVault, useSettings } from '../core/cache'
import { notify, open, useUnsavedSettings } from '../core/session'
import { Labeled, Segments, useJob } from '../ui/common'
import { Connection, OptionLine, Result, SaveLine, Secret, secretValue } from './Shared'

function HubForm({ data }: { data: SettingsInfo }) {
  const [form, set] = useState(data)
  const [secret, setSecret] = useState<string>()
  const { busy, run } = useJob()
  const dirty = JSON.stringify(form) !== JSON.stringify(data) || secret !== undefined
  useUnsavedSettings(dirty)
  const save = () =>
    run(async () => {
      const result = await api.configure({ ...form, api_key: secretValue(secret) })
      set(result)
      setSecret(undefined)
      cache.setQueryData(['settings'], result)
      refresh('health', 'settings')
      if (data.vault_server_url !== result.vault_server_url) {
        for (const key of ['gallery', 'presets', 'queue', 'statuses', 'my-submissions', 'library-item'])
          void cache.resetQueries({ queryKey: [key] })
        refreshVault()
      }
      notify('服务配置已保存')
    })
  return (
    <form
      className="setting-stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (data.mock_mode !== form.mock_mode)
          open({
            kind: 'confirm',
            title: form.mock_mode ? '切换为模拟生图？' : '切换为真实生图？',
            message:
              '更改会影响本机所有身份之后提交的任务。' +
              (form.mock_mode ? '新任务将生成模拟预览。' : '真实生成可能消耗积分或订阅额度。'),
            action: '确认保存',
            confirm: save,
          })
        else void save()
      }}
    >
      <fieldset className="setting-block" disabled={busy}>
        <OptionLine
          title={form.mock_mode ? '模拟生图' : '真实生图'}
          note={
            form.mock_mode
              ? '所有生图请求返回模拟结果。大模型功能与连接测试仍可能调用已配置的服务。'
              : '启用已配置的渠道，生图可能消耗订阅额度或产生费用。'
          }
        >
          <Segments
            label="生图模式"
            value={form.mock_mode ? 'mock' : 'real'}
            options={[
              { label: '真实', value: 'real' },
              { label: '模拟', value: 'mock' },
            ]}
            onChange={(choice) => set({ ...form, mock_mode: choice === 'mock' })}
          />
        </OptionLine>
      </fieldset>
      <fieldset className="setting-block" disabled={busy}>
        <h3>RunningHub</h3>
        <Segments
          label="RunningHub 站点"
          value={form.base_url}
          onChange={(base_url) => set({ ...form, base_url })}
          options={[
            { value: 'https://www.runninghub.cn', label: '国内站 .cn' },
            { value: 'https://www.runninghub.ai', label: '国际站 .ai' },
          ]}
        />
        <Secret mask={data.api_key} value={secret} onChange={setSecret} clearable />
        <Connection
          key={data.base_url + data.api_key}
          disabled={dirty}
          test={async () => {
            const result = await api.testHub()
            if (!result.connected) throw new Error('暂时无法连接此账户。')
            const account = result.account
            const details = [
              ['remainCoins', '金币'],
              ['remainPoint', '积分'],
              ['remainMoney', '余额'],
              ['currentTaskCounts', '进行中任务'],
            ].flatMap(([key, label]) => {
              const value = account[key]
              return typeof value === 'number' || (typeof value === 'string' && value !== '')
                ? [
                    label +
                      ' ' +
                      value +
                      (key === 'remainMoney' && account.currency ? ' ' + account.currency : ''),
                  ]
                : []
            })
            return ['RunningHub 账户连接正常', ...details].join(' · ')
          }}
        />
      </fieldset>
      <fieldset className="setting-block" disabled={busy}>
        <Labeled title="团队资产库地址" extra={<small>可选</small>}>
          <input
            aria-label="团队资产库地址"
            type="url"
            maxLength={2048}
            placeholder="留空使用本机资产库"
            value={form.vault_server_url}
            onChange={(e) => set({ ...form, vault_server_url: e.target.value })}
          />
        </Labeled>
        <p>填写团队服务根地址后，申请、审批和模板由该服务处理。原有本地数据不会自动迁移。</p>
      </fieldset>
      <SaveLine busy={busy} disabled={!dirty}>
        {dirty && <small>有尚未保存的更改</small>}
      </SaveLine>
    </form>
  )
}
export default function Hub() {
  const query = useSettings()
  return <Result query={query}>{(data) => <HubForm data={data} key={JSON.stringify(data)} />}</Result>
}
