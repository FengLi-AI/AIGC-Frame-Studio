import type { ExecutionMode, NodeFieldMapping, Template } from '../types.ts'
import type { Binding } from '../api.ts'
import { BASE, MASK, STYLE } from '../studio/form.ts'
import { CONCEPT, WHITE, GRAPHIC, REFINE } from '../studio/workflows.ts'

export type Mapping = { field: string; nodeId: string; fieldName: string }
// The server switches to its generic schema when leaving the seven built-in branches.
// These keys are suggestions for creating bindings. Rendering always uses /templates.
const generic: Record<string, string[]> = {
  [WHITE]: [BASE, 'style', 'prompt', STYLE, 'strength'],
  [CONCEPT]: ['prompt', STYLE, 'aspect_ratio', 'batch_size'],
  [GRAPHIC]: ['prompt', 'style', 'background'],
  [REFINE]: [BASE, 'mode', MASK, 'prompt'],
}
export const keysFor = (t: Template) =>
  t.builtin_routing && generic[t.id] ? generic[t.id] : t.ui_schema.fields.map((f) => f.key)
export const rowsFor = (template: Template) =>
  Object.entries(template.field_mappings).map(([field, binding]) => ({ field, ...binding }))
export const isHub = (mode: ExecutionMode) => mode === 'runninghub_workflow' || mode === 'runninghub_webapp'
export function binding(mode: ExecutionMode, id: string, rows: Mapping[]): Binding {
  const target = id.trim()
  if (!target && mode !== 'mock') throw new Error('请指定执行渠道或工作流编号。')
  const targets = new Set<string>()
  const inputs = new Map<string, NodeFieldMapping>()
  if (isHub(mode))
    for (const row of rows) {
      const field = row.field.trim(),
        nodeId = row.nodeId.trim(),
        fieldName = row.fieldName.trim()
      if (!(field && nodeId && fieldName)) throw new Error('请补全映射，或移除不需要的行。')
      const key = JSON.stringify([nodeId, fieldName])
      if (inputs.has(field)) throw new Error('重复绑定的输入字段 ' + field)
      if (targets.has(key)) throw new Error('每个节点字段只可绑定一个输入。')
      targets.add(key)
      inputs.set(field, { nodeId, fieldName })
    }
  return {
    execution_mode: mode,
    runninghub_id: mode === 'mock' ? null : target,
    field_mappings: Object.fromEntries(inputs),
  }
}
