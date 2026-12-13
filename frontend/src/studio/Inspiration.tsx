import { useState } from 'react'
import { ArrowUpRight, Heart, Maximize2, ExternalLink } from 'lucide-react'
import { api, STREAM } from '../api'
import { type CatalogTemplateItem } from '../data/templateCatalog'
import { examples, presetRoute, studyDraft } from '../data/studies'
import { sampleSources } from '../data/sampleSources'
import { mergeAssets, refresh, useAssets, useTemplates } from '../core/cache'
import { open, setDraft, toggleFavorite, useSession, notify } from '../core/session'
import { Dialog, IconButton, Picture, useJob } from '../ui/common'
import { Params, PromptText } from '../ui/Recipe'
import { FREE } from './workflows'
import { read, write } from '../core/util'
import { raw } from './form'

// Only a deliberate "apply" copies selected inputs into the local project.
// Opening or favoriting a recipe must never enqueue a task, or import a file.
export default function Inspiration({ item, close }: { item: CatalogTemplateItem; close: () => void }) {
  const saved = useSession((s) => s.favorites.includes(item.id))
  const { busy, run } = useJob()
  const samples = examples(item)
  const [include, setInclude] = useState(samples.map((x) => x.key))
  const { data: assets } = useAssets(STREAM)
  const { data: templates } = useTemplates()
  const selected = samples.filter((x) => include.includes(x.key))
  const draft = studyDraft(item, Object.fromEntries(selected.map((x) => [x.key, 'sample'])))
  const source = sampleSources[item.coverUrl]
  async function apply() {
    if (item.backendTemplateId !== FREE && !templates?.some((t) => t.id === item.backendTemplateId))
      throw new Error('工作流列表未就绪。请稍后重试。')
    const slots: Record<string, string> = {}
    for (const pic of selected) {
      const key = 'aigc.v21.sample.' + pic.url
      const previous = read<string>(key, '')
      if (previous && assets?.some((a) => a.id === previous)) {
        slots[pic.key] = previous
        continue
      }
      const response = await fetch(pic.url)
      if (!response.ok) throw new Error(pic.label + '读取失败。取消勾选后可换成自己的图片。')
      const file = await response.blob()
      if (!file.type.startsWith('image/')) throw new Error('样图格式异常，请换成自己的图片。')
      const result = await api.upload(
        new File([file], pic.url.split('/').pop()!, { type: file.type }),
        STREAM,
      )
      mergeAssets(STREAM, [result])
      slots[pic.key] = result.id
      write(key, result.id)
    }
    if (selected.length) refresh('assets')
    setDraft(STREAM, studyDraft(item, slots), true)
    close()
    notify('配方已填入创作框，可继续调整')
  }
  return (
    <Dialog
      className="catalog-details"
      title={item.name}
      onClose={close}
      busy={busy}
      tools={
        <IconButton
          label={saved ? '取消收藏' : '收藏模板'}
          aria-pressed={saved}
          onClick={() => toggleFavorite(item.id)}
        >
          <Heart size={17} fill={saved ? 'currentColor' : 'none'} />
        </IconButton>
      }
    >
      <div className="inspiration-body">
        <button
          className="detail-image"
          aria-label="查看模板大图"
          onClick={() => open({ kind: 'preview', url: item.coverUrl, title: item.name })}
        >
          <Picture url={item.coverUrl} alt={item.name} />
          <Maximize2 size={17} />
        </button>
        <div className="dialog-content">
          <div className="row">
            <span className="tag">{item.subCategory}</span>
            <strong>{presetRoute(item)}</strong>
          </div>
          <PromptText title="创作提示词" prompt={raw(draft.values.prompt)} />
          <Params values={draft.values} />
          {!!samples.length && (
            <div className="sample-inputs">
              <strong>一并带入示例图</strong>
              {samples.map((pic) => (
                <div key={pic.key} className="row">
                  <button
                    className="sample-thumb"
                    onClick={() => open({ kind: 'preview', title: pic.label, url: pic.url })}
                  >
                    <Picture url={pic.url} alt={'查看' + pic.label} />
                  </button>
                  <label>
                    <input
                      type="checkbox"
                      disabled={busy}
                      checked={include.includes(pic.key)}
                      onChange={(e) =>
                        setInclude(
                          e.target.checked ? [...include, pic.key] : include.filter((k) => k !== pic.key),
                        )
                      }
                    />
                    {pic.label}
                  </label>
                  {sampleSources[pic.url] && (
                    <a href={sampleSources[pic.url]} target="_blank" rel="noreferrer">
                      来源 <ExternalLink size={12} />
                    </a>
                  )}
                </div>
              ))}
              <span>取消勾选可换自己的图。应用时只导入本地素材。</span>
            </div>
          )}
          <small>
            封面为风格示意，仅供内部参考。
            {source && (
              <a href={source} target="_blank" rel="noreferrer">
                Pinterest 原帖 <ExternalLink size={12} />
              </a>
            )}
          </small>
        </div>
      </div>
      <footer className="dialog-foot">
        <span className="fill">应用后可改参数，确认生成才使用额度。</span>
        <button className="btn primary" disabled={busy} onClick={() => void run(apply)}>
          {busy ? '正在带入…' : '应用模板'}
          <ArrowUpRight size={16} />
        </button>
      </footer>
    </Dialog>
  )
}
