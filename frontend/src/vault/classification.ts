import type { VaultDirection, VaultItem, VaultSourceType, VaultStatus } from '../types.ts'
import { VAULT_TAXONOMY } from '../types.ts'
export const directions: Record<VaultDirection, string> = { spatial: '空间设计', graphic: '平面设计' }
export const sources: Record<VaultSourceType, string> = {
  generated: '创作成图',
  template_sync: '团队模板',
  local_upload: '本地参考图',
}
export const statuses: Record<VaultStatus, string> = {
  pending: '待审批',
  approved: '已通过',
  rejected: '已退回',
  archived: '已下架',
}
export const itemName = (item: VaultItem) =>
  item.preset_name ||
  item.prompt
    ?.trim()
    .split(/[，。！？\n]/)[0]
    ?.slice(0, 40) ||
  item.sub_category + ' · ' + item.width + ' × ' + item.height
export const isStyle = (item: VaultItem) => item.submission_type === 'template'
export const canPromote = (item: VaultItem) =>
  item.status === 'approved' &&
  item.source_type === 'generated' &&
  !!item.template_id &&
  !!item.source_asset_id &&
  !item.model_id &&
  !item.linked_preset_id
export const splitTags = (input: string) =>
  input
    .split(/[,，;；、\n]/)
    .map((t) => t.trim())
    .filter(Boolean)
export function checkTags(tags: string[]) {
  if (tags.length < 3 || tags.length > 5) return '需要 3 到 5 个标签'
  if (new Set(tags).size !== tags.length) return '标签不能重复'
  if (tags.some((t) => !/[\u3400-\u9fff]/.test(t) || /[\p{C}\p{Zl}\p{Zp}]/u.test(t)))
    return '每个标签至少包含一个汉字，不能含控制字符'
  return ''
}
export function classification(item: VaultItem) {
  const { direction, sub_category, tags } = item
  return {
    direction,
    sub_category: VAULT_TAXONOMY[direction].includes(sub_category)
      ? sub_category
      : VAULT_TAXONOMY[direction][0],
    tags: tags.join('，'),
  }
}

type Edits = ReturnType<typeof classification>
// Only substitute known labels. Designer-authored phrases must survive a
// change of taxonomy; the previous list stays available for review.
export function reclassify(edits: Edits, direction: VaultDirection, sub_category: string) {
  const changes = new Set<string>()
  const tags = splitTags(edits.tags).map((tag) => {
    const next =
      tag === directions[edits.direction]
        ? directions[direction]
        : tag === edits.sub_category ||
            (direction !== edits.direction && VAULT_TAXONOMY[edits.direction].includes(tag))
          ? sub_category
          : tag
    if (next !== tag) changes.add(tag)
    return next
  })
  return { changes: [...changes], edits: { direction, sub_category, tags: [...new Set(tags)].join('，') } }
}

export const reviewKey = (actor: string, item: VaultItem) =>
  'aigc.v21.review.' + JSON.stringify([actor, item.id, item.created_at])
export function initialReview(item: VaultItem) {
  return { edits: classification(item), name: item.preset_name || '', reason: '' }
}
export type ReviewDraft = ReturnType<typeof initialReview>
export function safeReview(data: unknown, item: VaultItem) {
  const draft = data as ReviewDraft
  const edits = draft?.edits
  return item.status === 'pending' &&
    typeof draft?.name === 'string' &&
    typeof draft?.reason === 'string' &&
    typeof edits?.tags === 'string' &&
    ['spatial', 'graphic'].includes(edits?.direction) &&
    VAULT_TAXONOMY[edits.direction].includes(edits.sub_category)
    ? draft
    : initialReview(item)
}
