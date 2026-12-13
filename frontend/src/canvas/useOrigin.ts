import { STREAM } from '../api'
import { useProjects, useAssets, useTasks, useStatuses } from '../core/cache'
import type { Asset } from '../types'
import type { Origin } from './origin'

export function useOrigin(asset?: Asset, node?: Origin, known?: Asset) {
  const projects = useProjects()
  const requested = node?.origin_asset_id ? node.origin_project_id || STREAM : (known || asset)?.project_id
  const project = projects.data?.find((p) => p.id === requested)
  const pid = requested === STREAM ? STREAM : project?.id || ''
  const sources = useAssets(pid)
  const assets = sources.data || []
  const origin = known || assets.find((a) => a.id === node?.origin_asset_id)
  const current = origin ?? asset
  const tasks = useTasks(pid)
  const task = tasks.data?.find(
    (t) => t.id === current?.source_task_id && t.output_asset_ids.includes(current!.id),
  )
  const before = assets.find((a) => a.id === (current?.parent_asset_id ?? task?.parent_asset_id))
  const status = useStatuses(pid).data?.[current?.id || '']
  const vaultId = status?.status === 'approved' ? status.vault_id : node?.origin_vault_id
  const label = pid === STREAM ? '创作记录' : project?.name
  return {
    pid,
    assets,
    origin,
    task,
    before,
    vaultId,
    label,
    loading: !!requested && (projects.isPending || (!!pid && (sources.isPending || tasks.isPending))),
  }
}
