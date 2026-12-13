import test from 'node:test'
import assert from 'node:assert/strict'
import { draftKey, readBook, recentDraft, saveBook, stash } from '../src/studio/drafts.ts'
import { blank } from '../src/studio/form.ts'
import { WHITE, REFINE, CONCEPT } from '../src/studio/workflows.ts'
import { elapsed, taskStage, problem, taskEngine } from '../src/studio/taskStatus.ts'
import { alphaChannel, fitted, constrain, cropBox } from '../src/ui/viewGeometry.ts'
import { importedOrigin } from '../src/canvas/origin.ts'
import { alignSelection, selectionPlacement } from '../src/canvas/geometry.ts'
import { reclassify, safeReview } from '../src/vault/classification.ts'

const notebook = () => ({ drafts: {}, preserved: {}, previous: {} })
test('per-layer edits and explicit upscale remain separate across projects and presets', () => {
  const a = { ...blank(REFINE), source: 'a', values: { prompt: '展柜换成磨砂玻璃' } }
  const b = { ...a, source: 'b', values: { prompt: '只处理右侧墙面' } }
  const up = { ...a, values: { mode: 'upscale', new_resolution: '3840' } }
  let book = stash(notebook(), 'A', a)
  book = stash(book, 'A', b, true)
  book = stash(book, 'B', { ...a, values: { prompt: '天花灯带' } })
  book = stash(book, 'A', up, true)
  assert.equal(recentDraft(book, 'A', 'a', REFINE, 'edit'), a)
  assert.equal(recentDraft(book, 'A', 'a', REFINE, 'upscale'), up)
  assert.equal(recentDraft(book, 'A', 'b', REFINE, 'edit'), b)
  assert.equal(book.previous.A, b)
  assert.equal(recentDraft(book, 'B', 'a', REFINE, 'edit').values.prompt, '天花灯带')
  assert.equal(recentDraft(book, 'B', 'b'), undefined)
  const preset = { ...blank(WHITE), presetId: 'wood' }
  assert.notEqual(draftKey('A', preset), draftKey('A', { ...preset, presetId: 'metal' }))
})
test('draft recovery is scoped by actor, skips corrupt entries and caps only old drafts', (t) => {
  const saved = new Map()
  const storage = globalThis.localStorage
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: { getItem: (k) => saved.get(k), setItem: (k, v) => saved.set(k, v) },
  })
  t.after(() => Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: storage }))
  let book = notebook()
  for (let i = 0; i < 155; i++) book = stash(book, 'A', { ...blank(CONCEPT), name: '款式 ' + i })
  book = stash(book, 'B', blank())
  book.drafts.invalid = { model: [], values: null }
  saveBook('同事', book)
  const ready = readBook('同事')
  assert.deepEqual(Object.keys(ready.drafts), ['A', 'B'])
  assert.equal(ready.drafts.A.name, '款式 154')
  assert.equal(Object.keys(ready.preserved).length, 150)
  assert.deepEqual(readBook('总监'), notebook())
})
test('classification changes only known tags and makes review drafts safe on return', () => {
  const before = {
    direction: 'spatial',
    sub_category: '白模参考',
    tags: '空间设计，白模参考，木质展柜，软膜天花',
  }
  const result = reclassify(before, 'graphic', '排版与版式')
  assert.deepEqual(result.changes, ['空间设计', '白模参考'])
  assert.equal(result.edits.tags, '平面设计，排版与版式，木质展柜，软膜天花')
  const item = { ...before, status: 'pending', tags: ['旧标签'] }
  const local = { edits: result.edits, name: '手册排版', reason: '需要补充材质' }
  assert.equal(safeReview(local, item), local)
  assert.equal(safeReview(local, { ...item, status: 'approved' }).edits.tags, '旧标签')
  assert.equal(safeReview({ ...local, edits: { ...local.edits, sub_category: '无效分类' } }, item).name, '')
})
test('copied layer retains original identity across imports without trusting pending approval', () => {
  const src = { id: 'x', parent_asset_id: 'original', project_id: 'p1', source_task_id: 'task-1' }
  const origin = importedOrigin(
    src,
    null,
    null,
    { template_id: WHITE },
    { status: 'pending', vault_id: 'no' },
  )
  assert.deepEqual(origin, {
    origin_project_id: 'p1',
    origin_task_id: 'task-1',
    origin_asset_id: 'x',
    origin_parent_id: 'original',
    origin_template_id: WHITE,
  })
  assert.deepEqual(importedOrigin({ id: 'copy' }, null, { ...origin, prompt: 'private' }), origin)
  const fromVault = importedOrigin(
    { id: 'copy', project_id: 'p2' },
    { id: 'shared', source_project_id: 'p1', source_asset_id: 'x', linked_preset_id: 'preset' },
  )
  assert.equal(fromVault.origin_asset_id, 'x')
  assert.equal(fromVault.origin_vault_id, 'shared')
  assert.equal(fromVault.origin_preset_id, 'preset')
})
test('alignment and distribution respect selection, toolbar stays in visible viewport', () => {
  const nodes = [
    { id: 'a', x: 35, y: 10, width: 20, height: 16 },
    { id: 'b', x: 220, y: 42, width: 22, height: 24 },
    { id: 'c', x: 145, y: 62, width: 26, height: 14 },
    { id: 'd', x: 10, y: 5, width: 20, height: 16 },
  ]
  for (const [type, axis, expected] of [
    ['left', 'x', 35],
    ['top', 'y', 10],
  ]) {
    const changed = alignSelection(nodes, ['a', 'c', 'b'], type)
    assert.ok(changed.slice(0, 3).every((n) => n[axis] === expected))
    assert.equal(changed[3], nodes[3])
  }
  for (const [mode, axis, extent, ratio, target] of [
    ['bottom', 'y', 'height', 1, 76],
    ['right', 'x', 'width', 1, 242],
    ['center', 'x', 'width', 0.5, 138.5],
    ['middle', 'y', 'height', 0.5, 43],
  ]) {
    const group = alignSelection(nodes, ['a', 'b', 'c'], mode)
    assert.ok(group.slice(0, 3).every((n) => n[axis] + n[extent] * ratio === target))
    assert.equal(group[3], nodes[3])
  }
  assert.equal(alignSelection(nodes, ['a', 'c'], 'column'), nodes)
  const [a, b, c] = alignSelection(nodes, ['a', 'b', 'c'], 'row')
  assert.equal(c.x - a.x - a.width, b.x - c.x - c.width)
  assert.equal(b.x, 220)
  assert.equal(nodes[2].x, 145)
  const panel = selectionPlacement(a, { x: -300, y: -500, zoom: 1 }, { width: 1200, height: 700 }, 352, 510)
  assert.ok(panel.left - 255 > 352 && panel.top > 0)
})
test('actual aspect ratios, edge clamping in split view and safe crop guides', () => {
  const box = { width: 600, height: 450 }
  const fit = fitted(box, { width: 300, height: 900 }, 15)
  assert.deepEqual(fit, { width: 140, height: 420 })
  assert.deepEqual(constrain({ x: 170, y: -800, zoom: 2 }, box, fit), { x: 0, y: -195, zoom: 2 })
  assert.deepEqual(constrain({ x: 170, y: 100, zoom: 1 }, box, fit), { x: 0, y: 0, zoom: 1 })
  assert.deepEqual(cropBox({ width: 2400, height: 1200 }, 1), { width: 0.5, height: 1 })
  assert.equal(cropBox({ width: 1066, height: 600 }, 16 / 9), undefined)
  assert.equal(cropBox({ width: 2730, height: 1536 }, 1920 / 1080), undefined)
  assert.equal(cropBox(box, 0), undefined)
})
test('distinguish PNG alpha declarations, palette transparency, and unverified file headers', () => {
  const png = Buffer.alloc(48)
  png.writeUInt32BE(13, 8)
  png.write('IHDR', 12)
  png[25] = 6
  assert.equal(alphaChannel(png), true)
  png[25] = 3
  png.write('tRNS', 37)
  assert.equal(alphaChannel(png), true)
  png.write('IDAT', 37)
  assert.equal(alphaChannel(png), false)
  assert.equal(alphaChannel(png.subarray(0, 32)), null)
  assert.equal(alphaChannel(Uint8Array.from([255, 216])), false)
})
test('status copy does not suggest fabricated percentages or automatic paid retries', () => {
  const cli = {
    execution_mode: 'local_cli',
    model_id: 'cli_antigravity',
    created_at: '2026-12-12T10:00:00Z',
    updated_at: '2026-12-12T10:01:03Z',
  }
  assert.equal(taskEngine(cli), '本机 Gemini')
  assert.equal(elapsed({ ...cli, status: 'failed' }), '1 分 03 秒')
  assert.equal(taskStage({ ...cli, status: 'queued' }), '等待本机执行')
  assert.equal(taskStage({ ...cli, status: 'running' }), '本机生成中')
  assert.match(problem({ ...cli, error_message: '429' }), /不会自动重发/)
  assert.match(problem({ ...cli, error_message: 'timeout' }), /先在原渠道核对/)
  assert.equal(taskStage({ execution_mode: 'runninghub_workflow', remote_task_id: 'abc' }), '工作流执行中')
})

import { frameConflict } from '../src/studio/aspect.ts'

test('frame choices preserve text and obey the active workflow, including Chinese punctuation', () => {
  const options = ['16:10', '1:1', '9:16', '3:4']
  assert.deepEqual(frameConflict('下午16:10开场。横版 16：9，右侧留白。', '3:4', options, false), {
    value: '16:9',
    supported: false,
    revised: '下午16:10开场。竖版 3:4，右侧留白。',
  })
  assert.equal(frameConflict('画幅 17 ∶ 11，画面干净', '16:9', options, true).supported, true)
  assert.equal(frameConflict('竖图 9:16', '16:10', options, false).supported, true)
  assert.equal(frameConflict('横图 16:9', '1:1', options, false).revised, '方图 1:1')
  assert.equal(frameConflict('画幅为1920:1080', '16:9', options, true), undefined)
  for (const text of [
    '画一个1:1模型',
    '时刻 16:10',
    '画一个16:9的屏幕',
    '左图3:4，右图16:9',
    '下午 16:10，闭馆时间 18:00',
    '人像比例 8:1',
  ]) {
    assert.equal(frameConflict(text, '4:3', options, true), undefined, text)
  }
  assert.equal(frameConflict('16:9', '1:1', undefined, false), undefined)
})

import { addedTerms } from '../src/studio/promptTerms.ts'

test('proofreading suggestions link new constraints to their actual locations', () => {
  const original = '蓝色树脂，横版 16：9，留白 40 %，背景为无缝纸。'
  const text = '蓝色树脂，横版16:9，留白40%，背景为无缝纸。灯光5000K，配合两盏灯，展墙换成黄铜。无文字。5000K'
  const results = addedTerms(original, text)
  assert.deepEqual(
    results.map((x) => x.text),
    ['5000K', '两盏', '黄铜', '无文字'],
  )
  for (const { text: word, start } of results) assert.equal(text.slice(start, start + word.length), word)
  assert.equal(addedTerms('1100K', '100K').length, 1)
})
