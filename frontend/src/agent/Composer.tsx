import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react'
import { ArrowUp, ImagePlus, LoaderCircle, MapPin, Paperclip, X } from 'lucide-react'
import type { CanvasNode } from '../types'
import { IconButton } from '../ui/common'
import { notify } from '../core/session'
import { errorMessage, uid } from '../core/util'
import { agent, type Attachment, type Reference, type Turn } from './client'

export type Point = { x: number; y: number }
type Token = { node: CanvasNode; point?: Point; label: string }
export type Editor = {
  insert: (node: CanvasNode, point?: Point) => void
  append: (value: string) => void
  clear: () => void
}

const assetUrl = (id: string) => '/api/v1/assets/' + encodeURIComponent(id) + '/file'
export function ReferenceChip({
  reference,
  index,
  mark,
  locate,
}: {
  reference: Reference
  index: number
  mark?: number
  locate: (ref: Reference, mark?: number) => void
}) {
  const label = '图 ' + index + (mark ? ' · 标记 ' + mark : '')
  return (
    <button
      type="button"
      className="ag-token"
      aria-label={'在画布定位' + label}
      title={'在画布定位' + label}
      onClick={() => locate(reference, mark)}
    >
      <img src={assetUrl(reference.asset_id)} alt="" />
      {label}
    </button>
  )
}

// The editor owns its DOM. Only tokens made here can reference a canvas asset.
// Read text and tokens in DOM order, so inserting in the middle, undo and delete
// yield the same image order the user sees.
function readEditor(root: HTMLElement, tokens: Map<string, Token>) {
  const references: Reference[] = []
  const labels: { key: string; index: number; label: string }[] = []
  let message = ''
  const visit = (n: Node) => {
    if (n.nodeType === Node.TEXT_NODE) {
      message += n.textContent
      return
    }
    if (!(n instanceof HTMLElement)) return
    const key = n.dataset.token
    if (key) {
      const value = tokens.get(key)
      if (!value) return
      let i = references.findIndex((r) => r.node_id === value.node.id)
      if (i < 0)
        i = references.push({ node_id: value.node.id, asset_id: value.node.asset_id, markers: [] }) - 1
      const marker = value.point ? labels.length + 1 : 0
      if (value.point) {
        labels.push({ key, index: marker, label: value.label })
        references[i].markers.push({ ...value.point, index: marker, label: value.label })
      }
      const tag = '图 ' + (i + 1) + (marker ? ' · 标记 ' + marker : '')
      const text = n.querySelector('b')
      if (text && text.textContent !== tag) text.textContent = tag
      n.setAttribute('aria-label', '移除' + tag)
      message += '【' + tag + '】'
      return
    }
    if (n.tagName === 'BR') {
      message += '\n'
      return
    }
    const line = n.tagName === 'DIV' || n.tagName === 'P'
    if (line && message && !message.endsWith('\n')) message += '\n'
    n.childNodes.forEach(visit)
    if (line && !message.endsWith('\n')) message += '\n'
  }
  root.childNodes.forEach(visit)
  return { references, labels, message: message.replace(/\u200B/g, '').trim() }
}

type Props = {
  pid: string
  busy: boolean
  selected: CanvasNode[]
  marking: boolean
  toggleMark: () => void
  onReferences: (refs: Reference[]) => void
  onSend: (turn: Turn, attachments: Attachment[]) => Promise<boolean>
}
export const AgentComposer = forwardRef<Editor, Props>(function AgentComposer(
  { pid, busy, selected, marking, toggleMark, onReferences, onSend },
  handle,
) {
  const root = useRef<HTMLDivElement>(null),
    input = useRef<HTMLInputElement>(null)
  const tokens = useRef(new Map<string, Token>()),
    caret = useRef<Range>()
  const [draft, setDraft] = useState<ReturnType<typeof readEditor>>({
    references: [],
    labels: [],
    message: '',
  })
  const [files, setFiles] = useState<Attachment[]>([])
  const [uploading, setUploading] = useState(false)
  const requestId = useRef(uid('turn'))
  const locked = busy || uploading
  function remember() {
    const selection = window.getSelection()
    if (!selection?.rangeCount || !root.current) return
    const r = selection.getRangeAt(0)
    if (root.current.contains(r.startContainer) && root.current.contains(r.endContainer))
      caret.current = r.cloneRange()
  }
  useEffect(() => {
    document.addEventListener('selectionchange', remember)
    return () => document.removeEventListener('selectionchange', remember)
  }, [])
  function sync() {
    const d = readEditor(root.current!, tokens.current)
    setDraft(d)
    onReferences(d.references)
    requestId.current = uid('turn')
  }
  function clear() {
    root.current?.replaceChildren()
    caret.current = undefined
    tokens.current.clear()
    setFiles([])
    if (root.current) sync()
  }
  function put(node: Node, atEnd = false) {
    const el = root.current!
    const stored = caret.current
    const r =
      stored && !atEnd && el.contains(stored.commonAncestorContainer)
        ? stored.cloneRange()
        : document.createRange()
    if (!stored || atEnd || !el.contains(stored.commonAncestorContainer)) {
      r.selectNodeContents(el)
      r.collapse(false)
    }
    el.focus({ preventScroll: true })
    r.deleteContents()
    r.insertNode(node)
    r.setStartAfter(node)
    r.collapse(true)
    const selection = window.getSelection()
    selection?.removeAllRanges()
    selection?.addRange(r)
    caret.current = r.cloneRange()
    sync()
    el.scrollTop = el.scrollHeight
  }
  function insert(node: CanvasNode, point?: Point) {
    if (locked) {
      notify('请等本轮回复完成后再添加图片。')
      return
    }
    const current = readEditor(root.current!, tokens.current)
    const same = current.references.find((r) => r.node_id === node.id)
    if (!same && current.references.length + files.length >= 3) {
      notify('一次最多发送 3 张图片或文档。', true)
      return
    }
    if (same && same.asset_id !== node.asset_id) {
      notify('原图已替换，请先移除旧引用。', true)
      return
    }
    if (same && !point) {
      root.current?.focus()
      return
    }
    if (same && same.markers.length >= 6) {
      notify('每张图最多添加 6 个标记。', true)
      return
    }
    const key = uid('token')
    tokens.current.set(key, { node, point, label: '' })
    const chip = document.createElement('span')
    chip.className = 'ag-token'
    chip.dataset.token = key
    chip.setAttribute('role', 'button')
    chip.contentEditable = 'false'
    chip.draggable = false
    chip.title = '点击移除 ' + node.title
    const thumb = document.createElement('img')
    thumb.src = assetUrl(node.asset_id)
    thumb.draggable = false
    thumb.alt = ''
    chip.append(thumb, document.createElement('b'), '×')
    put(chip)
  }
  function append(value: string) {
    if (locked) return
    put(document.createTextNode((draft.message ? ' ' : '') + value), true)
  }
  useImperativeHandle(handle, () => ({ insert, append, clear }))
  async function attach(list: File[]) {
    if (locked || !list.length) return
    if (files.length + draft.references.length + list.length > 3) {
      notify('每轮最多发送 3 个文件，含画布引用。', true)
      return
    }
    setUploading(true)
    try {
      for (const f of list) {
        const max = /\.(pdf|pptx|txt)$/i.test(f.name) ? 15 : 10
        if (f.size > max * 1024 * 1024) throw new Error('该文件超过 ' + max + ' MB，请先压缩或选取关键页。')
        const result = await agent.attach(pid, f)
        requestId.current = uid('turn')
        setFiles((prev) => [...prev, result])
      }
    } catch (e) {
      notify(errorMessage(e), true)
    } finally {
      setUploading(false)
    }
  }
  async function submit() {
    const { message, references } = readEditor(root.current!, tokens.current)
    if (locked || (!message && !files.length)) return
    if (message.length > 12000) {
      notify('请输入 12000 字以内的消息。', true)
      return
    }
    const ok = await onSend(
      {
        client_request_id: requestId.current,
        message,
        references,
        attachment_ids: files.map((f) => f.attachment_id),
      },
      files,
    )
    if (ok) clear()
  }
  return (
    <footer className="ag-compose">
      {draft.labels.map((m) => (
        <label key={m.key} className="ag-mark-note">
          <span>{m.index}</span>
          <input
            aria-label={'标记 ' + m.index + ' 说明'}
            maxLength={72}
            placeholder="这里想怎么改？"
            value={m.label}
            disabled={locked}
            onChange={(e) => {
              tokens.current.get(m.key)!.label = e.target.value
              sync()
            }}
          />
          <IconButton
            label={'移除标记 ' + m.index}
            disabled={locked}
            onClick={() => {
              root.current?.querySelector('[data-token="' + m.key + '"]')?.remove()
              sync()
            }}
          >
            <X size={13} />
          </IconButton>
        </label>
      ))}
      <div className="ag-entry">
        {!!files.length && (
          <div className="ag-files">
            {files.map((f) => (
              <button
                key={f.attachment_id}
                title={'移除 ' + f.filename}
                className="ag-file"
                disabled={locked}
                onClick={() => {
                  requestId.current = uid('turn')
                  setFiles(files.filter((a) => a.attachment_id !== f.attachment_id))
                }}
              >
                {f.preview_url ? <img src={f.preview_url} alt="" /> : <Paperclip size={12} />}
                <span className="ellipsis">{f.filename}</span>
                <X size={12} />
              </button>
            ))}
          </div>
        )}
        <div
          className="ag-edit"
          ref={root}
          role="textbox"
          aria-label="给设计助手发消息"
          aria-multiline
          contentEditable={!locked}
          suppressContentEditableWarning
          spellCheck={false}
          data-empty={!draft.message}
          data-hint={files.length ? '想让我关注哪一页或哪一处？' : '说说你的想法，或点选画布图片…'}
          onInput={sync}
          onBlur={remember}
          onClick={(e) => {
            const hit = (e.target as Element).closest('[data-token]')
            if (hit && !locked) {
              hit.remove()
              sync()
            }
          }}
          onPaste={(e) => {
            e.preventDefault()
            if (locked) return
            if (e.clipboardData.files.length) void attach(Array.from(e.clipboardData.files))
            else {
              remember()
              put(document.createTextNode(e.clipboardData.getData('text/plain')))
            }
          }}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault()
            void attach(Array.from(e.dataTransfer.files))
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing || e.key !== 'Enter') return
            e.preventDefault()
            if (e.shiftKey) {
              remember()
              put(document.createTextNode('\n'))
            } else void submit()
          }}
        />
        <div className="ag-tools">
          <input
            ref={input}
            type="file"
            hidden
            multiple
            accept=".png,.jpg,.jpeg,.webp,.pdf,.pptx,.txt"
            onChange={(e) => {
              void attach(Array.from(e.target.files || []))
              e.target.value = ''
            }}
          />
          <IconButton label="添加图片或文档" disabled={locked} onClick={() => input.current?.click()}>
            {uploading ? <LoaderCircle className="spin" /> : <Paperclip />}
          </IconButton>
          <IconButton label="在画布上打标" aria-pressed={marking} disabled={locked} onClick={toggleMark}>
            <MapPin />
          </IconButton>
          {selected.length > 0 && (
            <button
              className="text-action"
              disabled={locked}
              onClick={() => selected.forEach((n) => insert(n))}
            >
              <ImagePlus size={15} />
              引用已选
            </button>
          )}
          <span className="fill" />
          <IconButton
            className="ag-send"
            label="发送消息"
            disabled={locked || (!draft.message && !files.length)}
            onClick={() => void submit()}
          >
            {busy ? <LoaderCircle className="spin" /> : <ArrowUp />}
          </IconButton>
        </div>
      </div>
      <small>
        {marking ? '请在图片上点击要讨论的位置。' : '点图引用 · ⌘ / Ctrl + 单击打标 · ⇧ Enter 换行'}
      </small>
    </footer>
  )
})
