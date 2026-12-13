import { useState } from 'react'
import { Check, RotateCw, Undo2 } from 'lucide-react'
import { api, ApiError, type Review } from '../api'
import { VAULT_TAXONOMY, type VaultItem, type VaultDirection } from '../types'
import { notify, report, open, useSession } from '../core/session'
import { refreshVault } from '../core/cache'
import { formatTime, read, write } from '../core/util'
import { Dialog, Labeled, Segments, Select, useJob } from '../ui/common'
import { Category, Origin, Recipe } from './Details'
import {
  checkTags,
  classification,
  directions,
  reclassify,
  initialReview,
  safeReview,
  reviewKey,
  type ReviewDraft,
  isStyle,
  splitTags,
  statuses,
} from './classification'

export function ReviewForm({ item, done }: { item: VaultItem; done: () => void }) {
  const actor = useSession((s) => s.role + '.' + s.name)
  const key = reviewKey(actor, item)
  const [draft, setDraft] = useState(() => safeReview(read(key, null), item))
  const [stored, saved] = useState(true)
  const [undo, remember] = useState<{ edits: ReviewDraft['edits']; changes: string[] }>()
  const { name, edits, reason } = draft
  const dirty = JSON.stringify(draft) !== JSON.stringify(initialReview(item))
  function update(patch: Partial<ReviewDraft>) {
    const next = { ...draft, ...patch }
    setDraft(next)
    saved(write(key, JSON.stringify(next) !== JSON.stringify(initialReview(item)) ? next : null))
  }
  function choose(direction: VaultDirection, sub = VAULT_TAXONOMY[direction][0]) {
    const next = reclassify(edits, direction, sub)
    remember(next.changes.length ? { edits, changes: next.changes } : undefined)
    update({ edits: next.edits })
  }
  function reset() {
    remember(undefined)
    setDraft(initialReview(item))
    saved(write(key, null))
  }
  const [rejecting, reject] = useState(false)
  const { busy, run } = useJob()
  const tags = splitTags(edits.tags)
  const invalid = checkTags(tags)
  const style = isStyle(item)
  const pending = item.status === 'pending'
  function decide(approve: boolean) {
    if (!approve && !reason.trim()) return
    const body: Review = approve
      ? { action: 'approve', ...edits, tags, preset_name: style ? name.trim() : undefined }
      : { action: 'reject', reject_reason: reason.trim() || undefined }
    void run(
      async () => {
        await api.review(item.id, body)
        write(key, null)
        reject(false)
        notify(approve ? (style ? '已入库，团队模板同步上线' : '已通过，作品已入库') : '已退回申请')
        done()
        refreshVault()
      },
      (e) => {
        if (e instanceof ApiError && e.status === 409) refreshVault()
        report(e)
      },
    )
  }
  function classify() {
    void run(
      async () => {
        const result = await api.classify(item.id)
        remember(undefined)
        update({ edits: classification(result) })
        refreshVault()
        notify(result.ai_classified ? '已按图像内容重新归类' : '本次使用本地规则归类，可继续手动调整。')
      },
      (e) => {
        refreshVault()
        report(e)
      },
    )
  }
  return (
    <div className="vault-side review-side">
      <div className="vault-info scroll">
        <Origin item={item} />
        {pending ? (
          <fieldset className="review-edit" disabled={busy}>
            {dirty && (
              <div className="review-draft" aria-live="polite">
                <span>{stored ? '有未提交修改 · 已存本机' : '未能保存，离开会丢失修改'}</span>
                <button type="button" className="text-action" onClick={reset}>
                  放弃修改
                </button>
              </div>
            )}
            {style && (
              <Labeled title="模板名称">
                <input
                  aria-label="模板名称"
                  value={name}
                  onChange={(e) => update({ name: e.target.value })}
                  maxLength={60}
                />
              </Labeled>
            )}
            <Labeled
              title="设计方向"
              extra={
                <button
                  className="text-action"
                  title="根据当前模型重新归类，覆盖当前分类和标签"
                  onClick={() =>
                    dirty
                      ? open({
                          kind: 'confirm',
                          title: '重新归类',
                          message: '将覆盖当前分类与标签，保留模板名和退回原因。',
                          action: '重新归类',
                          confirm: classify,
                        })
                      : classify()
                  }
                >
                  <RotateCw size={13} />
                  重新归类
                </button>
              }
            >
              <Segments
                label="设计方向"
                value={edits.direction}
                options={(Object.keys(directions) as VaultDirection[]).map((value) => ({
                  value,
                  label: directions[value],
                }))}
                onChange={(direction) => {
                  if (direction !== edits.direction) choose(direction)
                }}
              />
            </Labeled>
            <Labeled
              title="二级分类"
              extra={
                <small>
                  {edits.direction !== item.direction || edits.sub_category !== item.sub_category
                    ? '已手动调整'
                    : item.ai_classified
                      ? 'AI 初分'
                      : '规则初分'}
                </small>
              }
            >
              <Select
                label="二级分类"
                value={edits.sub_category}
                options={VAULT_TAXONOMY[edits.direction].map((value) => ({ label: value, value }))}
                onChange={(sub_category) => choose(edits.direction, sub_category)}
              />
            </Labeled>
            <Labeled title="作品标签" extra={<small>{tags.length} / 5</small>}>
              <textarea
                aria-label="作品标签"
                rows={2}
                placeholder="输入 3 到 5 个中文标签，以逗号分隔"
                value={edits.tags}
                onChange={(e) => {
                  remember(undefined)
                  update({ edits: { ...edits, tags: e.target.value } })
                }}
              />
              {invalid ? <small role="alert">{invalid}</small> : <small>用逗号分隔 3 到 5 个标签</small>}
              {undo && (
                <div className="tag-change">
                  <span>已替换旧标签「{undo.changes.join('、')}」</span>
                  <button
                    className="text-action"
                    onClick={() => {
                      update({ edits: undo.edits })
                      remember(undefined)
                    }}
                  >
                    撤销调整
                  </button>
                </div>
              )}
            </Labeled>
          </fieldset>
        ) : (
          <>
            <div className="review-result">
              <strong>{statuses[item.status]}</strong>
              <small>
                {item.reviewer_name} · {formatTime(item.reviewed_at, true)}
              </small>
              {item.reject_reason && <p>{item.reject_reason}</p>}
            </div>
            <Category item={item} />
          </>
        )}
        <Recipe item={item} inlinePrompt />
      </div>
      {pending && (
        <div className="review-foot">
          <button className="btn" disabled={busy} onClick={() => reject(true)}>
            <Undo2 size={15} />
            退回
          </button>
          <button
            className="btn primary fill"
            disabled={busy || !!invalid || (style && !name.trim())}
            onClick={() => decide(true)}
          >
            <Check size={15} />
            {style ? '通过并上线模板' : '通过并入库'}
          </button>
        </div>
      )}
      {rejecting && (
        <Dialog title="退回申请" busy={busy} onClose={() => reject(false)}>
          <div className="dialog-content">
            <Labeled title="退回原因" extra={<small>必填，申请人可见</small>}>
              <textarea
                autoFocus
                rows={4}
                aria-label="退回原因"
                placeholder="记录需要修改的地方"
                value={reason}
                onChange={(e) => update({ reason: e.target.value })}
              />
            </Labeled>
          </div>
          <div className="dialog-foot">
            <button className="btn" disabled={busy} onClick={() => reject(false)}>
              取消
            </button>
            <button className="btn danger" disabled={busy || !reason.trim()} onClick={() => decide(false)}>
              确认退回
            </button>
          </div>
        </Dialog>
      )}
    </div>
  )
}
