import { useState, useMemo } from 'react'
import {
  ArrowUpRight,
  Box,
  Brush,
  Heart,
  Layers3,
  Search,
  Shapes,
  SlidersHorizontal,
  Users,
  Wallpaper,
  Plus,
  Trash2,
  Check,
} from 'lucide-react'
import { api, STREAM } from '../api'
import { usePresets, useTemplates, refreshVault } from '../core/cache'
import { open, notify, toggleFavorite, useSession } from '../core/session'
import { IconButton, Picture, Popup, SearchBox, useJob, Failure, Empty, Pending } from '../ui/common'
import { TEMPLATE_CATALOG, type CatalogTemplateItem } from '../data/templateCatalog'
import { pickWorkflow, useTeamStyle } from './actions'
import { inputHint, presetRoute } from '../data/studies'
import { workflows, workflowCover, workflowName } from './workflows'
import Inspiration from './Inspiration'
import type { StylePreset } from '../types'

const workflowIcons = [Wallpaper, Box, Shapes, Brush]
const themes = { popup: '商业快闪', tech: '科技展厅', museum: '艺术博物馆', tourism: '文旅景区' }
const featured = [
  'cultural_corridor',
  'academic_poster',
  'white_model_render',
  'science_showroom',
  'festival_photo_spot',
  'glassmorphism_3d_icon',
  'nordic_art_museum',
  'fashion_atrium_popup',
  'museum_timeline_wall',
  'minimal_bauhaus_pattern',
]
function Tools() {
  const selected = useSession((s) => s.drafts[STREAM]?.template)
  const { data: templates, isPending, isError, refetch } = useTemplates()
  const [expanded, setExpanded] = useState(false)
  const builtins = workflows.filter((w) => !templates || templates.some((t) => t.id === w.id))
  const active = [
    ...builtins.map((w) => w.id),
    ...(templates ?? []).filter((t) => !workflows.some((w) => w.id === t.id)).map((t) => t.id),
  ]
  const shown = expanded ? active : active.slice(0, 4)
  if (!expanded && selected && active.includes(selected) && !shown.includes(selected)) shown[3] = selected
  if (templates && !templates.length) return null
  return (
    <section className="tools-shelf" aria-label="工作流工具">
      <div className="section-line">
        <h2>工作流工具</h2>
        {active.length > 4 && (
          <button
            type="button"
            className="text-action wf-reveal"
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            {expanded ? '收起' : '查看全部 · ' + active.length}
          </button>
        )}
        {isPending && <small role="status">正在读取工作流…</small>}
        {!templates && isError && (
          <button type="button" className="text-action" onClick={() => void refetch()}>
            重新读取工作流
          </button>
        )}
      </div>
      <div className="workflow-strip" role="group" aria-label="工作流" aria-busy={isPending}>
        {shown.map((id) => {
          const i = workflows.findIndex((w) => w.id === id)
          const Glyph = workflowIcons[i] || Layers3
          const tpl = templates?.find((t) => t.id === id)
          const w = {
            id,
            name: workflowName(id, templates),
            cover: tpl ? workflowCover(tpl) : workflows[i]?.cover,
          }
          return (
            <button
              key={w.id}
              type="button"
              aria-label={w.name}
              aria-pressed={selected === w.id}
              title={w.name}
              disabled={!tpl}
              onClick={() => tpl && pickWorkflow(STREAM, tpl)}
            >
              <img src={w.cover} alt="" draggable={false} />
              <span className="work-copy">
                <strong>
                  <Glyph size={18} />
                  <span className="ellipsis">{w.name}</span>
                </strong>
                <span>
                  {tpl?.custom_form
                    ? tpl.description
                    : ['文本或参考图起稿', '白模与风格图渲染', '图标、贴纸与装饰', '文字改图或高清放大'][i]}
                </span>
              </span>
              <span className="work-enter">
                <ArrowUpRight size={16} />
              </span>
            </button>
          )
        })}
      </div>
    </section>
  )
}
type StyleCard = {
  id: string
  name: string
  cover: string
  category: string
  direction: string
  tags: string[]
  count: number
  team?: StylePreset
  catalog?: CatalogTemplateItem
  popular?: boolean
  recommended?: boolean
}
function Tile({ item, pick, retire }: { item: StyleCard; pick: () => void; retire: () => void }) {
  const favorite = useSession((s) => s.favorites.includes(item.id))
  const director = useSession((s) => s.role !== 'member')
  return (
    <article className="style-card">
      <button
        type="button"
        className="tile-main"
        onClick={pick}
        aria-label={item.name}
        title={item.catalog?.description ?? item.name}
      >
        <div
          className={
            'style-image' +
            (item.direction === 'graphic' && item.category !== '美陈物料' ? ' art-sample' : '')
          }
        >
          <Picture url={item.cover} alt={item.name} lazy />
          {item.team && (
            <span className="team-mark">
              <Users size={13} />
              团队
            </span>
          )}
          <span className="tile-use">
            {item.team ? '应用模板' : '查看配方'}
            <ArrowUpRight size={15} />
          </span>
        </div>
        <div className="tile-caption">
          <strong className="ellipsis">{item.name}</strong>
        </div>
        <div className="tile-tags ellipsis">
          {item.catalog
            ? presetRoute(item.catalog) + '  ·  ' + inputHint(item.catalog)
            : item.team?.creator_name + '  ·  团队使用 ' + item.count + ' 次'}
        </div>
      </button>
      <IconButton
        label={favorite ? '取消收藏' : '收藏模板'}
        className="tile-heart"
        aria-pressed={favorite}
        onClick={() => toggleFavorite(item.id)}
      >
        <Heart size={16} fill={favorite ? 'currentColor' : 'none'} />
      </IconButton>
      {director && item.team && (
        <IconButton label="下架风格模板" className="tile-retire" onClick={retire}>
          <Trash2 size={15} />
        </IconButton>
      )}
    </article>
  )
}
const tabs = [
  ['all', '全部'],
  ['spatial', '空间设计'],
  ['graphic', '平面设计'],
  ['team', '团队模板'],
  ['saved', '收藏'],
]
const sorts = [
  ['all', '全部'],
  ['popular', '团队常用'],
  ['recommended', '推荐'],
]
export function Explore() {
  const [tab, setTab] = useState('all')
  const [search, setSearch] = useState('')
  const [category, setCategory] = useState('')
  const [sort, setSort] = useState('all')
  const [theme, setTheme] = useState('')
  const [detail, setDetail] = useState<StyleCard>()
  const [searching, setSearching] = useState(false)
  const favorites = useSession((s) => s.favorites)
  const presets = usePresets(sort === 'popular' ? 'popular' : 'latest')
  const teamAction = useJob()
  const cards = useMemo<StyleCard[]>(() => {
    const fromTeam: StyleCard[] = (presets.data ?? []).map((p) => ({
      id: p.id,
      name: p.name,
      category: p.sub_category,
      direction: p.direction,
      tags: p.tags,
      count: p.usage_count,
      team: p,
      cover: p.cover_url,
      popular: p.usage_count > 0,
      recommended: true,
    }))
    return [
      ...fromTeam,
      ...TEMPLATE_CATALOG.map((c) => ({
        id: c.id,
        name: c.name,
        category: c.subCategory,
        direction: c.direction,
        tags: c.tags,
        count: 0,
        catalog: c,
        cover: c.coverUrl,
        popular: false,
        recommended: c.recommended,
      })),
    ]
  }, [presets.data])
  const base = cards.filter(
    (c) =>
      tab === 'all' ||
      tab === c.direction ||
      (tab === 'team' && c.team) ||
      (tab === 'saved' && favorites.includes(c.id)),
  )
  const categories = Array.from(new Set(base.map((c) => c.category)))
  const filtered = base
    .filter(
      (c) =>
        (!category || c.category === category) &&
        (!theme || theme === c.catalog?.theme) &&
        (sort === 'all' || (sort === 'popular' ? c.popular : c.recommended)) &&
        [
          c.name,
          c.category,
          ...c.tags,
          c.team?.creator_name,
          c.team?.prompt,
          c.catalog?.name,
          c.catalog?.description,
          c.catalog && presetRoute(c.catalog),
          c.catalog && themes[c.catalog.theme],
        ]
          .join(' ')
          .toLowerCase()
          .includes(search.trim().toLowerCase()),
    )
    .sort((a, b) => {
      if (sort === 'popular') return b.count - a.count
      const rank = (card: StyleCard) =>
        card.team
          ? featured.length
          : featured.includes(card.id)
            ? featured.indexOf(card.id)
            : featured.length + 1
      return rank(a) - rank(b)
    })
  function pick(c: StyleCard) {
    if (c.team) {
      void teamAction.run(() => useTeamStyle(c.team!))
      return
    }
    setDetail(c)
  }
  function retire(c: StyleCard) {
    if (c.team)
      open({
        kind: 'confirm',
        title: '下架风格模板',
        message: '「' + c.name + '」将移出模板列表。资产库中的原图和配方会保留。',
        action: '下架模板',
        confirm: async () => {
          await api.retirePreset(c.id)
          refreshVault()
          notify('模板已下架')
        },
      })
  }
  function reset() {
    setTab('all')
    setCategory('')
    setSort('all')
    setTheme('')
    setSearch('')
    setSearching(false)
  }
  const filters = !!(theme || category || sort !== 'all')
  return (
    <div className="explore">
      <Tools />
      <section className="styles-library" aria-label="风格模板">
        <div className="library-bar">
          <h2>风格模板</h2>
          <div className="filter-tabs">
            {tabs.map(([key, name]) => (
              <button
                key={key}
                aria-pressed={tab === key}
                onClick={() => {
                  setTab(key)
                  setCategory('')
                  setTheme('')
                }}
              >
                {key === 'saved' && <Heart size={14} />} {name}
              </button>
            ))}
          </div>
          <div className="library-actions">
            <IconButton
              label="搜索模板"
              aria-pressed={searching}
              onClick={() => {
                setSearching(!searching)
                setSearch('')
              }}
            >
              <Search size={17} />
            </IconButton>
            <Popup
              label="筛选模板"
              align="right"
              className={'icon-button' + (filters ? ' active' : '')}
              trigger={<SlidersHorizontal size={17} />}
              panelClass="template-filters"
            >
              {(hide) => (
                <>
                  <div className="row between">
                    <strong>筛选模板</strong>
                    <button type="button" className="text-action" onClick={reset}>
                      重置
                    </button>
                  </div>
                  <div className="menu-label">精选</div>
                  <div className="pills">
                    {sorts.map(([id, name]) => (
                      <button type="button" key={id} aria-pressed={sort === id} onClick={() => setSort(id)}>
                        {name}
                      </button>
                    ))}
                  </div>
                  <div className="menu-label">分类</div>
                  <div className="pills">
                    {categories.map((key) => (
                      <button
                        type="button"
                        key={key}
                        aria-pressed={key === category}
                        onClick={() => setCategory(category === key ? '' : key)}
                      >
                        {key}
                      </button>
                    ))}
                  </div>
                  {tab !== 'team' && (
                    <>
                      <div className="menu-label">业务场景</div>
                      <div className="pills">
                        {Object.entries(themes).map(([key, name]) => (
                          <button
                            type="button"
                            key={key}
                            aria-pressed={theme === key}
                            onClick={() => setTheme(theme === key ? '' : key)}
                          >
                            {name}
                          </button>
                        ))}
                      </div>
                    </>
                  )}
                  <button className="btn dark full" onClick={hide}>
                    <Check size={15} />
                    查看 {filtered.length} 款模板
                  </button>
                </>
              )}
            </Popup>
          </div>
        </div>
        {searching && (
          <SearchBox
            value={search}
            set={setSearch}
            placeholder="搜索模板名称、分类、标签或贡献人"
            autoFocus
          />
        )}
        {filters && (
          <button className="text-action" onClick={reset}>
            {[
              sort !== 'all' && sorts.find((s) => s[0] === sort)?.[1],
              category,
              themes[theme as keyof typeof themes],
            ]
              .filter(Boolean)
              .join(' / ')}
            　清除筛选
          </button>
        )}
        {presets.error && <Failure error={presets.error} retry={presets.refetch} />}
        {teamAction.busy && <div className="busy-strip">正在载入风格配方与参考图…</div>}
        <div className="style-grid">
          {filtered.map((c) => (
            <Tile item={c} key={c.id} pick={() => pick(c)} retire={() => retire(c)} />
          ))}
        </div>
        {!filtered.length &&
          (presets.isPending ? (
            <Pending />
          ) : (
            <Empty
              icon={<Layers3 />}
              title={
                tab === 'team' && !base.length
                  ? '还没有上线的团队模板'
                  : tab === 'saved' && !base.length
                    ? '还没有收藏的模板'
                    : '没有符合条件的模板'
              }
              detail={
                tab === 'team'
                  ? '将工作流成图存为模板，通过审批后就能在这里复用。'
                  : '试试其他分类，或清除筛选。'
              }
            >
              <button className="btn" onClick={reset}>
                查看全部
              </button>
            </Empty>
          ))}
        <div className="list-end">
          <span>已显示 {filtered.length} 款</span>
          <button className="text-action" onClick={() => open({ kind: 'suggest' })}>
            <Plus size={14} />
            记录新工具需求
          </button>
        </div>
      </section>
      {detail?.catalog && <Inspiration close={() => setDetail(undefined)} item={detail.catalog} />}
    </div>
  )
}
