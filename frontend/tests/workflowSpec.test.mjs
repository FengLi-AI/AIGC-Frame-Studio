import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import {
  newField,
  parseGraph,
  resizeExample,
  setControl,
  slotsFor,
  validateForm,
} from '../src/settings/workflowSpec.ts'
import { blank, expectedRoute, fromRecipe, prepare, resolved, withAnchor } from '../src/studio/form.ts'

const raw = readFileSync(new URL('../public/examples/board-resize.api.json', import.meta.url), 'utf8')
const sample = () => resizeExample(parseGraph(raw))
function published(spec) {
  const fields = spec.fields.filter((f) => f.visible)
  return {
    id: 'flow_demo',
    execution_mode: spec.execution_mode,
    revision: 3,
    custom_form: true,
    field_mappings: Object.fromEntries(
      fields.map((f) => [f.key, { nodeId: f.nodeId, fieldName: f.fieldName }]),
    ),
    ui_schema: { fields },
    builtin_routing: false,
  }
}
const live = { mock_mode: false, api_key: '' }

test('ComfyUI API import accepts wrapped prompts, skips links and infers safe fields', () => {
  const graph = parseGraph('\uFEFF' + JSON.stringify({ prompt: JSON.parse(raw), client_id: 'demo' }))
  assert.deepEqual(graph, parseGraph(raw))
  const slots = slotsFor(graph)
  assert.equal(slots.length, 6)
  assert.ok(!slots.some((f) => f.nodeId === '2' && f.fieldName === 'image'))
  const spec = validateForm(resizeExample(graph))
  assert.deepEqual(
    spec.fields.filter((f) => f.visible).map((f) => f.type),
    ['image', 'number', 'number', 'select'],
  )
  assert.equal(spec.fields.find((f) => !f.visible).fieldName, 'upscale_method')
  assert.equal(spec.output_node, '3')
  assert.equal(newField(spec.fields, slots[0]).key, 'style_image_asset_id')
  assert.equal(
    newField([], { nodeId: '8', fieldName: 'text', value: '灯光', title: '正向', className: 'Prompt' }).key,
    'prompt',
  )
  const slider = newField([], {
    nodeId: '8',
    fieldName: 'denoise',
    value: 0.3,
    title: '采样',
    className: 'Sampler',
  })
  assert.equal(slider.type, 'slider')
  assert.equal(setControl(slider, 'toggle', []).default, false)
})

test('Node import and publication refuse untrusted, incomplete and inconsistent definitions', () => {
  assert.throws(() => parseGraph('{"nodes":[],"links":[]}'), /API/)
  assert.throws(() => parseGraph('{'), /解析/)
  assert.throws(() => parseGraph('{"1":{"class_type":"Node","inputs":{"api_key":"test"}}}'), /密钥/)
  assert.throws(() => parseGraph('{"1":{"class_type":"Node","inputs":{"ref":["missing",0]}}}'), /连线/)
  assert.throws(() => parseGraph('{"__proto__":{"class_type":"Foo","inputs":{}}}'))
  const spec = sample()
  assert.throws(() => validateForm({ ...spec, target: '' }), /服务地址/)
  assert.throws(() => validateForm({ ...spec, fields: [spec.fields[0], spec.fields[0]] }), /重复/)
  assert.throws(
    () => validateForm({ ...spec, fields: spec.fields.map((f) => ({ ...f, visible: false })) }),
    /开放/,
  )
  assert.throws(() => validateForm({ ...spec, fields: [{ ...spec.fields[0], nodeId: '2' }] }), /连线/)
  const hub = validateForm({ ...spec, execution_mode: 'runninghub_workflow', target: '123456' })
  assert.deepEqual(hub.graph, {})
  assert.equal(hub.output_node, '')
})

test('Published fields work on the canvas without a text prompt, fixed values never leave the server', () => {
  const tpl = published(sample())
  const draft = blank(tpl.id)
  assert.throws(() => prepare(draft, 'pid', tpl, live, [], []), /原图/)
  const anchored = withAnchor(draft, { id: 'blue' }, 'layer', tpl)
  anchored.values.prompt = 'legacy'
  anchored.values.param_upscale_method = 'wrong'
  assert.equal(resolved(anchored, tpl).fields.length, 4)
  const req = prepare(anchored, 'pid', tpl, live, [], [])
  assert.equal(req.parent_asset_id, 'blue')
  assert.equal(req.source_node_id, 'layer')
  assert.deepEqual(req.inputs, {
    base_image_asset_id: 'blue',
    width: 1200,
    height: 800,
    param_crop: 'center',
  })
  assert.deepEqual(expectedRoute(false, undefined, tpl, ''), { execution_mode: 'comfyui', target_id: null })
  assert.equal(expectedRoute(true, undefined, tpl, '').execution_mode, 'mock')
  anchored.values.width = 140.5
  assert.throws(() => prepare(anchored, 'pid', tpl, live, [], []), /步长/)
  assert.throws(() => prepare(anchored, 'pid', undefined, live, [], []), /不可用/)
})

test('Remix restores each custom image slot by name regardless of identical labels or upload order', () => {
  const draft = fromRecipe({
    template: 'flow_demo',
    refs: [
      { asset: { id: 'a' }, role: '参考图', field: 'picture_3' },
      { asset: { id: 'b' }, role: '参考图', field: 'style_image' },
      { asset: { id: 'c' }, role: '原图', field: 'base_image' },
    ],
  })
  assert.equal(draft.values.picture_3_asset_id, 'a')
  assert.equal(draft.values.style_image_asset_id, 'b')
  assert.equal(draft.values.base_image_asset_id, 'c')
})
