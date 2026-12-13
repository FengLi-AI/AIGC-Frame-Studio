import test from 'node:test'
import assert from 'node:assert/strict'
import {
  automaticModel,
  blank,
  BASE,
  MASK,
  STYLE,
  REFS,
  branch,
  fromRecipe,
  imageIds,
  maskCapable,
  prepare,
  refLimit,
  required,
  resolved,
  taskDraft,
  withAnchor,
} from '../src/studio/form.ts'
import { WHITE, CONCEPT, REFINE, GRAPHIC, FREE } from '../src/studio/workflows.ts'
import { checkTags, splitTags } from '../src/vault/classification.ts'
import { binding } from '../src/settings/binding.ts'
import { parseRoute, urlFor } from '../src/core/routes.ts'
import { existsSync } from 'node:fs'
import { studyDraft, examples } from '../src/data/studies.ts'
import { TEMPLATE_CATALOG } from '../src/data/templateCatalog.ts'
const stream = 'creation_stream'
const mock = { mock_mode: true, api_key: '' }
const live = { mock_mode: false, api_key: '****' }
const asset = { id: 'source', kind: 'upload', project_id: stream }
const ref = (id, role) => ({ role, asset: { ...asset, id } })
const template = (id, fields) => ({
  id,
  builtin_routing: true,
  workflow_ids: {},
  execution_mode: 'runninghub_workflow',
  ui_schema: { fields },
})
const prompt = { key: 'prompt', type: 'textarea', required: true, label: '描述' }
const selection = { key: 'mode', type: 'select', options: ['edit', 'upscale'], default: 'edit' }
const cli = {
  id: 'cli_codex',
  model_name: 'codex',
  base_url: '',
  is_configured: true,
  enabled: true,
  supports_reference_image: true,
  provider_type: 'local_cli',
}
const provider = { model_id: cli.id, max_reference_images: 5 }
const images = {
  ...cli,
  id: 'gpt_image',
  provider_type: 'openai_images',
  base_url: 'https://test.invalid/v1',
  model_name: 'image-model',
}
const seedream = {
  ...images,
  id: 'seedream',
  base_url: 'https://ark.cn-beijing.volces.com/api/v3',
  model_name: 'doubao-seedream-3-0-t2i-250415',
  supports_reference_image: false,
}
const refine = template(REFINE, [
  selection,
  { key: BASE, label: '原图', type: 'image', required: true },
  { ...prompt, required: false, required_if: { mode: 'edit' }, visible_if: { mode: 'edit' } },
  {
    key: 'new_resolution',
    type: 'select',
    options: ['2048', '3840'],
    default: '2048',
    visible_if: { mode: 'upscale' },
  },
])

test('free creation validates custom ratios, required prompts and batch limits without guessing a model', () => {
  const draft = blank()
  const submit = () => prepare(draft, stream, undefined, mock, [], [])
  assert.throws(submit, /画面描述/)
  draft.values = { prompt: '空间方案', aspect_ratio: '200:11', batch_size: 4 }
  assert.equal(submit().model_id, null)
  assert.equal(submit().inputs.resolution, '2K')
  for (const ratio of ['0:0', '-1:1', '16:9:1', '90909:1', '0.3:1']) {
    draft.values.aspect_ratio = ratio
    assert.throws(submit, /画幅/)
  }
  draft.values.aspect_ratio = '4:3'
  for (const count of [0, 1.2, 5, Infinity]) {
    draft.values.batch_size = count
    assert.throws(submit, /张数/)
  }
})

test('legacy references, square aliases and lowercase resolutions survive repeat generation', () => {
  const draft = taskDraft({
    template_id: FREE,
    inputs: {
      input_image_asset_id: 'source',
      style_image: 'style',
      reference_image_asset_ids: ['style', 'third'],
      resolution: '1k',
      aspect_ratio: '1:1 (Square)',
      prompt: '原文',
    },
  })
  const req = prepare(draft, stream, undefined, mock, [], [])
  assert.deepEqual(req.inputs[REFS], ['source', 'style', 'third'])
  assert.equal(req.parent_asset_id, 'source')
  assert.equal(req.inputs.aspect_ratio, '1:1')
  assert.equal(req.inputs.resolution, '1K')
  draft.values[REFS] = []
  assert.deepEqual(imageIds(draft.values), [])
  const work = taskDraft({ template_id: WHITE, inputs: { [REFS]: ['white', 'style'] } })
  assert.deepEqual(work.values, { [BASE]: 'white', [STYLE]: 'style' })
  const scalar = taskDraft({ template_id: CONCEPT, inputs: { reference_image_asset_id: 'old-image' } })
  assert.deepEqual(scalar.values, { [STYLE]: 'old-image' })
  const fromTemplate = fromRecipe({
    template: WHITE,
    refs: [ref('style', '风格参考图')],
    params: { engine: 'opensource' },
  })
  assert.equal(fromTemplate.values[BASE], undefined)
  assert.equal(fromTemplate.values[STYLE], 'style')
  assert.equal(branch(WHITE, fromTemplate.values), 'WF3B')
})

test('conditions change the payload and preserve hidden user input for switching back', () => {
  const draft = {
    ...blank(REFINE),
    values: { prompt: '保留原图', [BASE]: 'white', mode: 'upscale', new_resolution: '3840', [MASK]: 'old' },
  }
  const inputs = prepare(draft, stream, refine, live, [], []).inputs
  assert.deepEqual(inputs, { mode: 'upscale', new_resolution: '3840', [BASE]: 'white' })
  assert.equal(draft.values.prompt, '保留原图')
  assert.equal(branch(REFINE, inputs), 'WF4B')
  assert.equal(branch(REFINE, { mode: 'edit' }), 'WF4A')
  assert.equal(branch(WHITE, {}), 'WF3A')
  assert.equal(branch(GRAPHIC, {}), 'WF2')
  const concept = template(CONCEPT, [
    prompt,
    { key: STYLE, type: 'image' },
    { key: 'denoise', type: 'slider', min: 0.35, max: 0.85, default: 0.6, visible_if: { [STYLE]: true } },
    { key: 'batch_size', type: 'number', default: 1, visible_if: { [STYLE]: false } },
  ])
  const selected = { ...blank(CONCEPT), values: { prompt: '展厅', [STYLE]: 'asset', batch_size: 4 } }
  const resolvedValues = prepare(selected, stream, concept, mock, [], []).inputs
  assert.equal(branch(CONCEPT, resolvedValues), 'WF1B')
  assert.equal(resolvedValues.batch_size, undefined)
  assert.equal(resolvedValues.denoise, 0.6)
  selected.values[STYLE] = null
  assert.equal(branch(CONCEPT, selected.values), 'WF1')
  assert.equal(prepare(selected, stream, concept, mock, [], []).inputs.batch_size, 4)
})
test('mask keeps parent linkage, clears when replaced, and refuses incompatible live routes', () => {
  const draft = fromRecipe({
    template: REFINE,
    refs: [ref('base', '原图'), ref('mask', '遮罩图')],
    prompt: '擦除图案',
  })
  const { values, fields } = resolved(draft, refine)
  assert.equal(values.mode, 'inpaint')
  assert.ok(
    required(
      fields.find((f) => f.key === MASK),
      values,
    ),
  )
  assert.ok(!maskCapable(cli))
  assert.ok(maskCapable(images))
  draft.model = cli.id
  assert.throws(() => prepare(draft, stream, refine, live, [cli], [provider]), /涂抹/)
  draft.model = images.id
  const req = prepare(draft, stream, refine, live, [images], [])
  assert.equal(req.parent_asset_id, 'base')
  assert.equal(req.inputs[MASK], 'mask')
  assert.equal(withAnchor(draft, { ...asset, id: 'base' }, 'same-image', refine).values[MASK], 'mask')
  const moved = withAnchor(draft, asset, 'node', refine)
  assert.equal(moved.values[MASK], undefined)
  assert.equal(moved.values[BASE], asset.id)
  assert.throws(() => prepare(moved, stream, refine, live, [images], []), /遮罩/)
})
test('automatic route prediction respects local priority, image capacity, disable switches and text-only endpoints', () => {
  const models = [seedream, images, cli]
  assert.equal(automaticModel(models, [provider], 0, 1), cli)
  assert.equal(automaticModel(models, [{ ...provider, max_reference_images: 4 }], 5, 1), images)
  assert.equal(automaticModel([seedream], [], 0, 2), undefined)
  assert.equal(automaticModel([{ ...images, enabled: false }], [], 0, 1), undefined)
  assert.equal(refLimit(cli, [provider]), 5)
  const draft = {
    ...blank(),
    model: cli.id,
    values: { prompt: 'test', [REFS]: ['1', '2', '3', '4', '5', '6'] },
  }
  assert.throws(() => prepare(draft, stream, null, live, models, [provider]), /最多支持/)
})
test('custom workflow bindings validate unique inputs and node fields and omit incompatible mappings', () => {
  const row = { field: 'prompt', nodeId: '4', fieldName: 'text' }
  assert.throws(() => binding('runninghub_workflow', ' ', []), /指定/)
  assert.throws(() => binding('runninghub_workflow', 'real', [row, row]), /重复/)
  assert.throws(() => binding('runninghub_webapp', 'real', [row, { ...row, field: 'mode' }]), /一个输入/)
  assert.deepEqual(binding('model_api', ' custom ', [row]), {
    execution_mode: 'model_api',
    runninghub_id: 'custom',
    field_mappings: {},
  })
  assert.deepEqual(binding('mock', 'old', [row]), {
    execution_mode: 'mock',
    runninghub_id: null,
    field_mappings: {},
  })
})
test('custom RunningHub only sends mapped fields, including short image names and ordered lists', () => {
  const draft = { ...blank(WHITE), values: { [BASE]: 'source' } }
  const form = {
    ...template(WHITE, [
      { key: BASE, label: '白模', required: true, type: 'image' },
      { ...prompt, required: false },
      { key: 'style', default: '现代极简', type: 'select' },
    ]),
    builtin_routing: false,
    execution_mode: 'runninghub_webapp',
    field_mappings: { base_image: { nodeId: '4', fieldName: 'image' } },
  }
  assert.deepEqual(prepare(draft, stream, form, live, [], []).inputs, { [BASE]: 'source' })
  form.field_mappings = { [REFS]: { nodeId: '4', fieldName: 'images' } }
  assert.deepEqual(prepare(draft, stream, form, live, [], []).inputs, {
    [BASE]: 'source',
    [REFS]: ['source'],
  })
  form.field_mappings = { style: { nodeId: '4', fieldName: 'style' } }
  assert.throws(() => prepare(draft, stream, form, live, [], []), /白模/)
  form.field_mappings = {}
  assert.throws(() => prepare(draft, stream, form, live, [], []), /绑定/)
  assert.ok(prepare(draft, stream, form, mock, [], []).inputs.style)
})
test('approval tags follow backend length, uniqueness and Chinese character rules', () => {
  assert.deepEqual(splitTags(' 光影，装置、 空间;材质'), ['光影', '装置', '空间', '材质'])
  assert.equal(checkTags(splitTags('光影，装置、 空间;材质')), '')
  for (const input of ['光影,空间', '空间,空间,灯光', '空间,night,灯光', '展台,空间,木材,效果图,室内,灯光'])
    assert.ok(checkTags(splitTags(input)))
})
test('43 catalog recipes bind supported inputs and ship all example images without submitting', () => {
  const prompts = new Set()
  const routes = {}
  assert.equal(TEMPLATE_CATALOG.length, 43)
  assert.equal(new Set(TEMPLATE_CATALOG.map((item) => item.id)).size, 43)
  for (const item of TEMPLATE_CATALOG) {
    const pictures = examples(item)
    for (const url of [item.coverUrl, ...pictures.map((pic) => pic.url)]) {
      assert.ok(url.startsWith('/'))
      assert.ok(existsSync(new URL('../public' + url, import.meta.url)), url)
    }
    const draft = studyDraft(item, Object.fromEntries(pictures.map((pic) => [pic.key, 'file-' + pic.key])))
    assert.equal(draft.template, item.backendTemplateId)
    assert.equal(draft.presetId, item.id)
    assert.notEqual(draft.values.prompt, item.description)
    assert.match(draft.values.prompt, /[一-龥]/)
    prompts.add(draft.values.prompt)
    const route = item.modelId || branch(draft.template, draft.values)
    routes[route] = (routes[route] || 0) + 1
    if (draft.template === FREE) {
      assert.ok(['cli_antigravity', 'cli_codex'].includes(draft.model))
      assert.deepEqual(Object.keys(draft.values).sort(), [
        'aspect_ratio',
        'batch_size',
        'prompt',
        'resolution',
      ])
    } else if (draft.template === WHITE) {
      assert.ok(draft.values[BASE] && draft.values[STYLE])
      assert.ok(
        draft.values.engine === 'commercial'
          ? draft.values.resolution === '2k'
          : draft.values.style_weight > 0,
      )
    } else if (draft.template === REFINE) {
      assert.equal(draft.values.mode, 'edit')
      assert.ok(draft.values[BASE])
    } else if (draft.template === GRAPHIC) {
      assert.ok(draft.values.style)
    } else if (route === 'WF1B') {
      assert.ok(draft.values.denoise > 0 && draft.values.denoise <= 1)
      assert.equal(branch(draft.template, studyDraft(item).values), 'WF1')
    }
  }
  assert.equal(prompts.size, 43)
  assert.deepEqual(routes, {
    WF1: 12,
    WF1B: 4,
    WF2: 4,
    WF3A: 3,
    WF3B: 2,
    WF4A: 5,
    cli_codex: 8,
    cli_antigravity: 5,
  })
})
test('bookmarks round-trip encoded project IDs and check access before rendering settings', () => {
  const route = { page: 'canvas', project: '设计稿 / A+B' }
  assert.deepEqual(parseRoute(urlFor(route), 'member'), route)
  assert.equal(parseRoute('#/review', 'member').page, 'vault')
  assert.equal(parseRoute('#/settings/hub', 'director').settings, 'cli')
  assert.equal(parseRoute('#/settings/workflow', 'director').settings, 'workflow')
  assert.equal(parseRoute('#/settings/model', 'admin').settings, 'model')
  assert.equal(parseRoute('#/canvas/%', 'member').page, 'projects')
})
