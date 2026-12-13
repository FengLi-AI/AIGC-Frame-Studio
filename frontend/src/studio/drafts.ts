import { REFINE } from './workflows.ts'
import type { Draft } from './form.ts'
import { read, write } from '../core/util.ts'

export type Notebook = {
  drafts: Record<string, Draft>
  preserved: Record<string, Draft>
  previous: Record<string, Draft>
}
export const draftMode = (draft: Draft) => draft.values.mode || (draft.template === REFINE ? 'edit' : '')
export const draftKey = (pid: string, draft: Draft) =>
  JSON.stringify([
    pid,
    draft.source || '',
    draft.template,
    draftMode(draft),
    draft.presetId || draft.name || draft.label || '',
  ])

export const hasContent = (d?: Draft) =>
  !!d &&
  Boolean(
    d.name || d.model || d.source || Object.values(d.values).some((v) => (Array.isArray(v) ? v.length : v)),
  )

export function stash(book: Notebook, pid: string, next: Draft, deliberate = false): Notebook {
  const last = book.drafts[pid]
  const drafts = { ...book.drafts, [pid]: next }
  const preserve = last && draftKey(pid, last) !== draftKey(pid, next)
  let preserved = book.preserved
  if (preserve) {
    preserved = { ...preserved }
    delete preserved[draftKey(pid, next)]
    if (hasContent(last)) preserved[draftKey(pid, last)] = last
  }
  const previous =
    deliberate && hasContent(last) && last !== next ? { ...book.previous, [pid]: last } : book.previous
  return { drafts, preserved, previous }
}

function valid(d: unknown): d is Draft {
  if (!d || typeof d !== 'object') return false
  const t = d as Draft
  return (
    typeof t.template === 'string' &&
    typeof t.model === 'string' &&
    !!t.values &&
    typeof t.values === 'object' &&
    !Array.isArray(t.values)
  )
}

function notebookKey(actor: string) {
  return 'aigc.v21.drafts.' + actor
}
export function readBook(actor: string): Notebook {
  const data = read<Partial<Notebook>>(notebookKey(actor), {})
  const keep = (values?: Record<string, Draft>) =>
    Object.fromEntries(Object.entries(values || {}).filter(([, value]) => valid(value)))
  return { drafts: keep(data.drafts), preserved: keep(data.preserved), previous: keep(data.previous) }
}
export function saveBook(actor: string, { drafts, preserved, previous }: Notebook) {
  // Keep active projects intact. Only historical drafts are capped on disk.
  const recent = Object.fromEntries(Object.entries(preserved).slice(-150))
  return write(notebookKey(actor), { drafts, preserved: recent, previous })
}

// A choice of tool restores its own latest draft. An explicit action (for
// example, upscale) must never silently open a different tool or layer.
export function recentDraft(book: Notebook, pid: string, source?: string, template?: string, mode?: string) {
  const match = (d?: Draft) =>
    d && d.source === source && (!template || d.template === template) && (!mode || draftMode(d) === mode)
  if (match(book.drafts[pid])) return book.drafts[pid]
  const entry = Object.entries(book.preserved)
    .reverse()
    .find(([key, d]) => match(d) && key === draftKey(pid, d))
  return entry?.[1]
}
