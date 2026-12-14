import { useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { agent, type AgentConfig } from '../agent/client'
import { cache } from '../core/cache'
import { notify, useUnsavedSettings } from '../core/session'
import { Labeled, useJob } from '../ui/common'
import { Connection, Result, SaveLine, Secret, secretValue } from './Shared'

function Form({ data }: { data: AgentConfig }) {
  const [url, setUrl] = useState(data.dify_base_url)
  const [secret, setSecret] = useState<string>()
  const { busy, run } = useJob()
  const dirty = secret !== undefined || url !== data.dify_base_url
  useUnsavedSettings(dirty)
  return (
    <form
      className="setting-stack"
      onSubmit={(e) => {
        e.preventDefault()
        void run(async () => {
          const updated = await agent.update(url, secretValue(secret), secret === '')
          cache.setQueryData(['agent-config'], updated)
          setUrl(updated.dify_base_url)
          setSecret(undefined)
          notify('画布设计助手设置已保存')
        })
      }}
    >
      <fieldset className="setting-block" disabled={busy}>
        <div className="between">
          <h3>Dify 应用</h3>
          <span className={'tag ' + (data.dify_configured ? 'success' : '')}>
            {data.dify_configured ? '已配置' : '待配置'}
          </span>
        </div>
        <Labeled title="后端服务 API 地址">
          <input
            type="url"
            aria-label="Dify 接口地址"
            maxLength={512}
            required
            value={url}
            onChange={(e) => setUrl(e.target.value)}
          />
        </Labeled>
        <Secret clearable mask={data.dify_api_key} value={secret} onChange={setSecret} />
        <p>在 Dify 的「访问入口 → 后端服务 API」创建应用密钥。密钥只保存在本机后端。</p>
      </fieldset>
      <SaveLine busy={busy} disabled={!dirty}>
        <Connection
          key={data.dify_base_url + data.dify_api_key}
          disabled={!data.dify_configured || dirty || busy}
          test={async () => {
            const r = await agent.test()
            return '已连接 ' + r.app_name + (r.file_upload ? ' · 可发送附件' : ' · 附件未开启')
          }}
        />
      </SaveLine>
      <div className="setting-block">
        <h3>发送范围</h3>
        <p>
          发送消息时，助手会收到本轮文字、主动添加的附件、引用图片与生成描述，以及可用渠道清单。对话和联网检索会使用相应服务的额度。出图计划需另行确认，联调期间只支持本机模拟。
        </p>
      </div>
    </form>
  )
}
export default function AgentSettings() {
  const query = useQuery({ queryKey: ['agent-config'], queryFn: agent.config })
  return <Result query={query}>{(data) => <Form data={data} />}</Result>
}
