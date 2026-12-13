import type { Asset, CanvasNode, Task, VaultItem, VaultStatusSummary } from '../types.ts'
import { STREAM } from '../api.ts'

export type Origin = Pick<
  CanvasNode,
  | 'origin_project_id'
  | 'origin_task_id'
  | 'origin_vault_id'
  | 'origin_parent_id'
  | 'origin_template_id'
  | 'origin_preset_id'
  | 'origin_asset_id'
>

export function copyOrigin(n?: Origin): Origin {
  if (!n) return {}
  const {
    origin_project_id,
    origin_task_id,
    origin_vault_id,
    origin_parent_id,
    origin_template_id,
    origin_preset_id,
    origin_asset_id,
  } = n
  return Object.fromEntries(
    Object.entries({
      origin_project_id,
      origin_task_id,
      origin_vault_id,
      origin_parent_id,
      origin_template_id,
      origin_preset_id,
      origin_asset_id,
    }).filter(([, v]) => typeof v === 'string' && v.length),
  )
}

// Carry identities only. Permissions, live approval and the recipe are resolved
// when reading the layer, never trusted from the serialized canvas.
export function importedOrigin(
  asset?: Asset,
  item?: VaultItem,
  source?: Origin,
  task?: Task,
  status?: VaultStatusSummary,
): Origin {
  const previous = copyOrigin(source)
  if (previous.origin_asset_id || previous.origin_vault_id) return previous
  const originalId = item?.source_asset_id || asset?.id
  const known = asset?.id === originalId ? asset : undefined
  const approved = status?.status === 'approved' ? status : undefined
  return copyOrigin({
    origin_asset_id: originalId,
    origin_project_id: item?.source_project_id || known?.project_id || (originalId ? STREAM : undefined),
    origin_task_id: known?.source_task_id || undefined,
    origin_parent_id: known?.parent_asset_id || task?.parent_asset_id || undefined,
    origin_vault_id: item?.id || approved?.vault_id,
    origin_template_id: item?.template_id || task?.template_id || undefined,
    origin_preset_id: item?.linked_preset_id || approved?.linked_preset_id || undefined,
  })
}
