import { useState, useEffect, useRef } from 'react'
import { Check, Undo2 } from 'lucide-react'
import { Dialog } from '../ui/common'
import { open, useSession } from '../core/session'
import type { Draft } from './form'

import { addedTerms } from './promptTerms'

export function PromptReview({
  draft,
  suggestion,
  source,
  close,
  accept,
  existing = false,
}: {
  draft: Draft
  suggestion: string
  source?: string
  close: () => void
  accept: (p: string) => void
  existing?: boolean
}) {
  const original = String(draft.values.prompt || '')
  const [candidate, set] = useState(suggestion)
  const changes = existing ? [] : addedTerms(original, candidate)
  const editor = useRef<HTMLTextAreaElement>(null)
  const dirty = candidate !== suggestion
  useEffect(() => {
    if (!dirty) return
    function warn(e: BeforeUnloadEvent) {
      e.preventDefault()
      e.returnValue = ''
    }
    window.addEventListener('beforeunload', warn)
    return () => window.removeEventListener('beforeunload', warn)
  }, [dirty])
  function dismiss() {
    if (!dirty) return close()
    open({
      kind: 'confirm',
      title: '放弃刚才的文字修改？',
      message: '创作框会保留打开前的原文。取消后可继续编辑。',
      action: '放弃修改',
      confirm: close,
    })
  }
  const previous = useSession((s) => s.draftStorageError)
  return (
    <Dialog
      title={existing ? '展开编辑' : '核对优化提示词'}
      onClose={dismiss}
      className={'prompt-review ' + (existing ? 'single' : '')}
    >
      <div className="dialog-content">
        {existing ? null : (
          <div className="row between">
            <span>{source} · 采纳前可直接修改</span>
            <button className="text-action" onClick={() => set(suggestion)}>
              <Undo2 size={14} />
              重置建议
            </button>
          </div>
        )}
        <div className="prompt-columns">
          {!existing && (
            <section>
              <strong>原文</strong>
              <p>{original}</p>
            </section>
          )}
          <section>
            <strong>{existing ? '画面描述' : '优化稿'}</strong>
            <textarea
              ref={editor}
              aria-label={existing ? '完整画面描述' : '优化稿'}
              data-initial-focus
              value={candidate}
              onChange={(e) => set(e.target.value)}
            />
          </section>
        </div>
        {!!changes.length && !existing && (
          <div className="changed-terms">
            <span>核对新增条件 · 点击定位</span>
            {changes.map(({ text, start }) => (
              <button
                type="button"
                key={start}
                className="tag"
                title={'在优化稿中选中「' + text + '」'}
                onClick={() => {
                  const field = editor.current
                  if (!field) return
                  field.focus()
                  field.setSelectionRange(start, start + text.length)
                }}
              >
                {text}
              </button>
            ))}
          </div>
        )}
      </div>
      <footer className="dialog-foot">
        <small className="fill">
          {candidate.length} 字{previous ? ' · 浏览器未能保存草稿' : ''}
        </small>
        <button className="btn" onClick={dismiss}>
          {existing ? '取消' : '保留原文'}
        </button>
        <button className="btn dark" disabled={!candidate.trim()} onClick={() => accept(candidate)}>
          <Check size={15} />
          {existing ? '完成编辑' : '使用优化稿'}
        </button>
      </footer>
    </Dialog>
  )
}
