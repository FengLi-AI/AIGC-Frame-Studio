import { useState, lazy, Suspense } from 'react'
import { close, useSession, type Overlay, notify, switchActor, roles, copy } from '../core/session'
import { formatTime, read, write } from '../core/util'
import { Dialog, Labeled, Select, Picture, useJob } from './common'
import { applyAsset } from '../studio/actions'
import { Compare, Preview } from './Viewer'
import { CommandMenu } from './CommandMenu'
import { ProjectEditor, ProjectPicker } from '../canvas/Projects'
const LibraryPanels = lazy(() => import('../vault/LibraryPanels'))
const ChooseResult = lazy(() => import('./ChooseResult'))
const Mask = lazy(() => import('./Mask'))
function Confirm({ layer }: { layer: Extract<Overlay, { kind: 'confirm' }> }) {
  const { busy, run } = useJob()
  return (
    <Dialog title={layer.title} busy={busy} onClose={() => close(layer)}>
      <div className="dialog-content">{layer.message}</div>
      <footer className="dialog-foot">
        <button className="btn" disabled={busy} onClick={() => close(layer)}>
          取消
        </button>
        <button
          className={/删除|下架|丢弃|清空|覆盖|放弃/.test(layer.action) ? 'btn danger' : 'btn dark'}
          disabled={busy}
          onClick={() =>
            void run(async () => {
              await layer.confirm()
              close(layer)
            })
          }
        >
          {busy ? '处理中…' : layer.action}
        </button>
      </footer>
    </Dialog>
  )
}
function Publish({ layer }: { layer: Extract<Overlay, { kind: 'publish' }> }) {
  const [name, set] = useState(''),
    { busy, run } = useJob()
  return (
    <Dialog title="存为风格模板" onClose={() => close(layer)} busy={busy}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim())
            void run(async () => {
              await applyAsset(layer.assetId, name.trim())
              close(layer)
            })
        }}
      >
        <div className="dialog-content">
          <div className="preset-info">
            <Picture url={layer.url} />
            <div>
              <strong>{layer.title || '团队模板'}</strong>
              <p>总监通过后，成图将同步到资产库。模板保留风格参考图、提示词和参数。</p>
            </div>
          </div>
          <Labeled title="模板名称" extra={<small>{name.length} / 60</small>}>
            <input
              autoFocus
              value={name}
              required
              maxLength={60}
              aria-label="模板名称"
              placeholder="例如，暖白木饰面人文展厅"
              onChange={(e) => set(e.target.value)}
            />
          </Labeled>
        </div>
        <footer className="dialog-foot">
          <button className="btn dark" disabled={!name.trim() || busy}>
            {busy ? '正在提交…' : '提交审批'}
          </button>
        </footer>
      </form>
    </Dialog>
  )
}
function Profile() {
  const role = useSession((s) => s.role),
    name = useSession((s) => s.name)
  const [value, set] = useState(name)
  return (
    <Dialog title="个人身份" onClose={() => close()}>
      <form
        onSubmit={(e) => {
          e.preventDefault()
          switchActor(role, value)
        }}
      >
        <div className="dialog-content">
          <Labeled title={roles[role].label + ' · 署名'}>
            <input aria-label="署名" value={value} maxLength={64} onChange={(e) => set(e.target.value)} />
          </Labeled>
          <p>用于后续的入库申请和审批。身份由本机切换，项目和创作记录由本机共用。</p>
        </div>
        <footer className="dialog-foot">
          <button className="btn dark" disabled={!value.trim()}>
            保存署名
          </button>
        </footer>
      </form>
    </Dialog>
  )
}
function Notes({ feedback }: { feedback: boolean }) {
  const name = useSession((s) => s.name)
  const key = 'astra.notes.' + feedback + '.' + name
  const [entries, setEntries] = useState(() =>
    read<{ category: string; text: string; date: string }[]>(key, []),
  )
  const categories = feedback
    ? ['出图效果优化', '画布交互建议', '新模型接入', '问题反馈']
    : ['空间概念', '白模转图', '局部精修', '造型参考', '平面素材', '导视图标', '排版设计', '美陈物料']
  const [category, setCategory] = useState(categories[0]),
    [text, setText] = useState('')
  function save() {
    const list = [{ category, text: text.trim(), date: new Date().toISOString() }, ...entries]
    if (write(key, list)) {
      setEntries(list)
      setText('')
      notify('已保存到本机')
    } else notify('本机存储空间不足。', true)
  }
  return (
    <Dialog title={feedback ? '使用反馈' : '本机需求草稿'} onClose={() => close()}>
      <div className="dialog-content">
        <p>记录只保存在这台设备的浏览器中，可复制给团队。已有工作流的成图可直接通过「存为模板」提交审批。</p>
        <Select
          label="选择分类"
          options={categories.map((c) => ({ label: c, value: c }))}
          value={category}
          onChange={setCategory}
        />
        <textarea
          rows={4}
          aria-label="内容"
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={
            feedback ? '描述遇到的问题，或你希望改进的地方…' : '模板名称、希望解决的问题和使用场景…'
          }
        />
        <button className="btn dark" disabled={!text.trim()} onClick={save}>
          保存到本机
        </button>
        {entries.map((item) => (
          <button
            key={item.date}
            className="note-entry"
            title="复制记录"
            onClick={() => void copy(item.category + '\n' + item.text)}
          >
            <small>
              {item.category} · {formatTime(item.date, true)} · 复制
            </small>
            <p>{item.text}</p>
          </button>
        ))}
      </div>
    </Dialog>
  )
}
function Help() {
  const items = [
    ['⌘ / Ctrl + K', '快速查找'],
    ['Enter · Shift + Enter', '生成 · 提示词换行'],
    ['V · H · 空格拖动', '选择 · 抓手 · 临时平移'],
    ['滚轮 · 触控板捏合', '以指针为中心缩放'],
    ['⌘ + 0 · ⌘ + 1', '适应画布 · 100%'],
    ['⌥ 拖动 · ⌘ + D', '复制节点'],
    ['Shift 拖动 · ⌘ 拖动', '锁定方向 · 暂停吸附'],
    ['方向键 · Shift + 方向键', '移动 1 / 10 像素'],
    ['⌘ + Z · ⇧⌘ + Z', '撤销 · 重做'],
    ['⌘ + V', '粘贴图片到画布'],
    ['B · E · [ / ]', '遮罩画笔 · 橡皮擦 · 调整笔径'],
    ['M', '检查黑白遮罩'],
    ['双击图像', '查看配方与原图对比'],
  ]
  return (
    <Dialog title="快捷键与帮助" onClose={() => close()}>
      <div className="dialog-content">
        {items.map(([k, v]) => (
          <div className="row between" key={k}>
            <kbd>{k}</kbd>
            <span>{v}</span>
          </div>
        ))}
        <small>Windows 下用 Ctrl 代替 ⌘，Alt 代替 ⌥。</small>
      </div>
    </Dialog>
  )
}
function renderLayer(layer: Overlay) {
  switch (layer.kind) {
    case 'my-submissions':
    case 'reference':
    case 'library':
      return <LibraryPanels layer={layer} />
    case 'new':
      return <ProjectEditor layer={layer} />
    case 'send':
      return <ProjectPicker layer={layer} />
    case 'confirm':
      return <Confirm layer={layer} />
    case 'pick-result':
      return <ChooseResult task={layer.task} />
    case 'compare':
      return <Compare layer={layer} />
    case 'preview':
      return <Preview layer={layer} />
    case 'publish':
      return <Publish layer={layer} />
    case 'mask':
      return <Mask layer={layer} />
    case 'feedback':
    case 'suggest':
      return <Notes feedback={layer.kind === 'feedback'} />
    case 'profile':
      return <Profile />
    case 'search':
      return <CommandMenu />
    case 'help':
      return <Help />
  }
}
export default function OverlayHost() {
  const layers = useSession((s) => s.overlays)
  return (
    <>
      {layers.map((layer, i) => (
        <Suspense key={layer.kind + i} fallback={null}>
          {renderLayer(layer)}
        </Suspense>
      ))}
    </>
  )
}
