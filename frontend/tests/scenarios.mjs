import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { checkGestures } from './gestures.mjs'
import { checkInterface } from './interface.mjs'
export async function exercise({ page: p, call, until, upstream, base, context }) {
  // Optional review evidence comes only from our disposable test database.
  const capture = async (name, page = p) => {
    if (process.env.AIGC_E2E_SCREENSHOTS !== '1') return
    const folder = '../storage/test-artifacts/v21'
    await mkdir(folder, { recursive: true })
    await page.screenshot({ path: folder + '/' + name + '.png', animations: 'disabled' })
  }
  const b = (name, scope = p) => scope.getByRole('button', { name, exact: true })
  const click = (name, scope) => b(name, scope).click()
  const field = (name, scope = p) => scope.getByLabel(name, { exact: true })
  const fill = (name, value, scope) => field(name, scope).fill(value)
  const pick = async (name, choice, scope) => {
    await click(name, scope)
    await p.locator('.popup .menu-item').filter({ hasText: choice }).first().click()
  }
  const waitFor = (selector) => p.locator(selector).first().waitFor()
  const count = async (selector, n) =>
    until(
      () => p.locator(selector).count(),
      (c) => c === n,
      selector + ' x ' + n,
    )
  const text = async (t, scope = p) => scope.getByText(t, { exact: true }).first().waitFor()
  const action = async (method, path, interact) => {
    const [response] = await Promise.all([
      p.waitForResponse(
        (r) => r.request().method() === method && new URL(r.url()).pathname === '/api/v1' + path,
      ),
      interact(),
    ])
    const result = await response.json()
    assert.equal(result.ok, true, path + ' ' + JSON.stringify(result.error))
    return result.data
  }
  const role = async (label) => {
    await click('个人与角色')
    await click(label)
  }
  const stream = 'creation_stream'
  const art = 'public/templates/parametric_form.jpg',
    style = 'public/templates/tool_concept.png'
  const prompt = field('画面描述')
  await count('.style-card', 43)
  assert.equal(await p.locator('.brand b').textContent(), 'Frame Studio')
  assert.equal(await p.locator('.brand').getAttribute('aria-label'), 'Frame Studio 创作台')
  assert.match(await p.title(), / · Frame Studio$/)
  const extra = await context.browser().newContext({ reducedMotion: 'no-preference' })
  const studio = await extra.newPage()
  await studio.clock.install()
  await studio.goto(base)
  const tools = studio.locator('.workflow-strip button')
  await tools.first().waitFor()
  const labels = await tools.allTextContents()
  assert.equal(labels.length, 4)
  const draft = studio.getByLabel('画面描述', { exact: true })
  let frameRequests = 0
  studio.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/v1/tasks') frameRequests++
  })
  const ratioBrief = '竖版 3：4，给春季花市做一张活动海报'
  await draft.fill(ratioBrief)
  await click('生成图像', studio)
  await text('按当前画幅 16:9 生成？', studio)
  await click('取消', studio)
  await click('文字改为 16:9', studio)
  assert.equal(await draft.inputValue(), '横版 16:9，给春季花市做一张活动海报')
  await click('还原', studio)
  await click('画幅改为 3:4', studio)
  assert.equal(await draft.inputValue(), ratioBrief)
  assert.equal(await studio.locator('.frame-conflict').count(), 0)
  assert.equal(frameRequests, 0)
  const description = '将入口灯光改为暖白，保留中庭结构。'.repeat(21)
  await draft.fill(description)
  await studio.clock.fastForward(5300)
  assert.deepEqual(await tools.allTextContents(), labels)
  assert.equal(await draft.inputValue(), description)
  await studio.reload()
  await draft.waitFor()
  assert.equal(await draft.inputValue(), description)
  await click('展开编辑', studio)
  const longDraftField = studio.getByLabel('完整画面描述', { exact: true })
  await longDraftField.fill(description + '保留地面倒影。')
  await studio.keyboard.press('Escape')
  await text('放弃刚才的文字修改？', studio)
  await studio.keyboard.press('Escape')
  await click('完成编辑', studio)
  assert.equal(await draft.inputValue(), description + '保留地面倒影。')
  assert.equal(frameRequests, 0)
  await extra.close()
  console.log('✓ Frame Studio branding, stable workflows and long draft recovery')

  const unfold = async () => {
    if (await p.locator('button.reopen-composer').isVisible())
      await p.locator('button.reopen-composer').click()
  }
  const task = async (pid = stream, expected = 'succeeded') => {
    const label = (await b('开始放大').isVisible()) ? '开始放大' : pid === stream ? '生成图像' : '生成到画布'
    const t = await action('POST', '/tasks', () => click(label))
    assert.equal(t.project_id, pid)
    const finished = await until(
      () => call('/tasks/' + t.id),
      (x) => ['succeeded', 'failed'].includes(x.status),
      t.id,
    )
    assert.equal(finished.status, expected, finished.error_message || t.template_id)
    if (expected === 'succeeded') {
      assert.ok(finished.output_assets.length > 0)
      const result = finished.output_assets[0]
      if (pid === stream) await waitFor('.output-image img[src="' + result.url + '"]')
    }
    if (pid === stream) await unfold()
    return finished
  }
  const toCreate = async () => {
    await click('创作台')
    await waitFor('.workflow-strip')
    await unfold()
  }
  const chooseFlow = async (label) => {
    await toCreate()
    await p.locator('.workflow-strip').getByTitle(label, { exact: true }).click()
  }
  const addImage = async (label, file) => {
    const popup = label === '参考图' && (await p.locator('.add-reference').isVisible())
    if (popup) await click('添加参考图')
    const [chooser] = await Promise.all([
      p.waitForEvent('filechooser'),
      click(popup ? '从电脑上传' : '添加' + label),
    ])
    return action('POST', '/assets/upload', () => chooser.setFiles(file))
  }
  const review = async (entry, approve = true, template = false) => {
    await click('审批')
    const path = '/vault/submissions/' + entry.id + '/review'
    await waitFor('.review-edit')
    if (!approve) {
      await click('退回')
      await fill('退回原因', '请完善材质标注')
    }
    const result = await action('POST', path, () =>
      click(approve ? (template ? '通过并上线模板' : '通过并入库') : '确认退回'),
    )
    assert.equal(result.status, approve ? 'approved' : 'rejected')
    await count('.review-edit', 0)
    return result
  }
  await click('搜索模板')
  await fill('搜索模板名称、分类、标签或贡献人', '包豪斯导览')
  await count('.style-card', 1)
  await click('搜索模板')
  await count('.style-card', 43)
  await click('瑞士国际主义网格海报构图')
  await click('应用模板')
  assert.ok((await prompt.inputValue()).includes('六栏'))
  assert.match(await p.locator('.control-aspect_ratio').innerText(), /3:4/)
  await click('白模转图 · 清水混凝土美术馆')
  await action('POST', '/assets/upload', () => click('应用模板'))
  await count('.ref-thumb', 2)
  assert.ok((await prompt.inputValue()).includes('混凝土'))
  await click('重置当前参数')
  await count('.ref-thumb', 0)
  await click('返回自由创作')
  const original = '白模转效果图，暖白木饰面展厅'
  const hint = await action('POST', '/prompts/recommend-template', () => prompt.fill(original))
  assert.equal(hint.template_id, 'white_model_render')
  await waitFor('.recommend')
  await action('POST', '/prompts/optimize', () => click('优化提示词'))
  await click('使用优化稿')
  await click('还原')
  assert.equal(await prompt.inputValue(), original)
  await click('画幅比例')
  await click('自定义画幅')
  await fill('比例宽度', '5')
  await fill('比例高度', '4')
  await click('应用')
  await click('生成张数')
  await click('增加张数')
  await p.keyboard.press('Escape')
  await addImage('参考图', art)
  await count('.ref-thumb', 1)
  const first = await task()
  assert.equal(first.execution_mode, 'mock')
  assert.equal(first.inputs.aspect_ratio, '5:4')
  assert.equal(first.output_assets.length, 2)
  const originalAsset = first.output_assets[0]
  await action('PATCH', '/assets/' + originalAsset.id, () => click('标记采用', p.locator('.output').first()))
  await click('已采用')
  await count('.output', 1)
  await click('原图对比')
  const dialog = p.locator('dialog[open]').last()
  await waitFor('.compare-handle')
  await p.locator('.compare-handle').press('ArrowRight')
  assert.equal(await p.locator('.compare-handle').getAttribute('aria-valuenow'), '52')
  await click('并排')
  await count('.viewer-half', 2)
  await click('单图')
  await count('.viewer-half', 1)
  const applied = await action('POST', '/vault/submissions', () => click('申请入库', dialog))
  await click('关闭', dialog)
  assert.equal(applied.status, 'pending')
  const rejected = await review(applied, false)
  assert.equal(rejected.reject_reason, '请完善材质标注')
  await click('创作记录')
  const reapplied = await action('POST', '/vault/submissions', () => b('重新申请').first().click())
  await review(reapplied)
  console.log('✓ Recommendation, optimizer undo, batch, adoption, comparison, rejection and reapplication')

  await click('设置')
  const tabs = () => p.locator('.settings-nav nav button').allInnerTexts()
  await role('普通同事')
  assert.deepEqual(await tabs(), ['身份与外观', '本机 CLI'])
  assert.equal(await b('审批').count(), 0)
  await action('POST', '/cli-providers/codex/detect', () => click('检测 codex'))
  const toggleCli = () => action('PUT', '/cli-providers/codex', () => field('启用 codex').click())
  assert.equal((await toggleCli()).enabled, false)
  assert.equal((await toggleCli()).enabled, true)
  await click('身份与外观')
  for (const label of ['深色', '跟随系统', '定时切换', '浅色']) {
    await click(label)
    assert.equal(await b(label).getAttribute('aria-pressed'), 'true')
    if (label === '深色') assert.equal(await p.locator('html').getAttribute('data-theme'), 'dark')
  }
  await role('设计总监')
  assert.deepEqual(await tabs(), ['身份与外观', '本机 CLI', '工作流绑定'])
  await click('工作流绑定')
  assert.equal(await b('新增工作流').count(), 0)
  assert.equal(await b('编辑工作流').count(), 0)
  await pick('执行渠道', 'RunningHub 应用')
  await fill('RunningHub ID', 'fixture-webapp')
  await click('添加映射')
  await fill('节点 ID 1', '12')
  await fill('节点字段 1', 'image')
  const saveBindings = () => action('PUT', '/templates/white_model_render/binding', () => click('保存绑定'))
  const custom = await saveBindings()
  assert.equal(custom.execution_mode, 'runninghub_webapp')
  assert.deepEqual(custom.field_mappings.base_image_asset_id, { nodeId: '12', fieldName: 'image' })
  assert.equal(custom.builtin_routing, false)
  await click('填入内置配置')
  assert.equal((await saveBindings()).builtin_routing, true)
  await role('系统管理员')
  assert.equal((await tabs()).length, 8)
  assert.ok((await tabs()).includes('设计助手'))
  console.log('✓ Three role views, themes, CLI controls, custom binding and built-in restoration')
  {
    await click('工作流绑定')
    await click('新增工作流')
    await click('载入尺寸适配示例')
    await count('.wf-param', 5)
    await click('预览')
    await field('宽度').waitFor()
    assert.equal(await p.locator('.wf-expanded').count(), 0)
    await click('配置')
    const flow = await action('POST', '/templates', () => click('创建工作流'))
    assert.equal(flow.execution_mode, 'comfyui')
    assert.equal(flow.ui_schema.fields.length, 4)
    assert.equal(flow.custom_form, true)
    assert.ok(!JSON.stringify(flow).includes('lanczos'))
    await count('.binding-choices button', 5)
    const flowPath = '/templates/' + flow.id
    const def = await action('GET', flowPath + '/definition', () => click('编辑工作流'))
    assert.equal(def.fields.length, 5)
    await fill('工作流名称', '适配展板竖版')
    await p.locator('.wf-toggle').filter({ hasText: '采样方式' }).click()
    await field('允许设计师调整').click()
    const edited = await action('PUT', flowPath, () => click('保存工作流'))
    assert.equal(edited.name, '适配展板竖版')
    assert.equal(edited.ui_schema.fields.length, 5)
    await click('删除')
    await action('DELETE', flowPath, () => click('删除工作流', dialog))
    await count('.binding-choices button', 4)
    const refine = (await call('/templates')).find((t) => t.id === 'image_refine_inpaint')
    await p.locator('.binding-choices button').filter({ hasText: '改图与放大' }).click()
    await click('删除')
    await action('DELETE', '/templates/' + refine.id, () => click('删除工作流', dialog))
    await count('.binding-choices button', 3)
    await p.locator('.wf-restore button').click()
    const restored = await action('POST', '/templates/' + refine.id + '/restore', () =>
      click('恢复内置工作流', dialog),
    )
    assert.equal(restored.builtin_routing, true)
    await count('.binding-choices button', 4)
    console.log('✓ Admin workflow create, private parameters, edit, delete and built-in restoration')
  }
  await click('通用大模型')
  await fill('接口根地址', 'https://fixture.invalid/v1')
  await fill('模型名称', 'fixture-vision')
  await fill('API Key', 'fixture-secret-vision')
  const llm = await action('PUT', '/llm/config', () => click('保存更改'))
  assert.equal(llm.is_configured, true)
  assert.ok(llm.api_key.startsWith('****'))
  await action('POST', '/llm/test', () => click('测试连接'))
  await click('提示词优化师')
  await fill('系统指令', '优化展厅空间的指令，保留材质要求。')
  await fill('试写提示词', '构造一个采光庭院')
  const optimized = await action('POST', '/prompts/optimize', () => click('试写'))
  assert.equal(optimized.used_model, 'fixture-vision')
  await action('PUT', '/prompt-optimizer/config', () => click('保存更改'))
  await click('恢复默认')
  const reset = await action('PUT', '/prompt-optimizer/config', () => click('恢复默认', dialog))
  assert.equal(reset.system_prompt, reset.default_system_prompt)
  await click('RunningHub 与服务')
  await click('真实')
  await click('工作流绑定')
  await b('放弃修改并离开').waitFor()
  await p.keyboard.press('Escape')
  await b('放弃修改并离开').waitFor({ state: 'hidden' })
  await fill('API Key', 'fixture-hub-key')
  await click('保存更改')
  // Leave a second designer's tab open while the administrator switches
  // simulation off. Use an isolated client so it does not inherit our draft.
  const designer = await context.browser().newContext({ reducedMotion: 'reduce' })
  const oldPage = await designer.newPage()
  // Hold the initial template response to reproduce a fast click on a cold page.
  let allowTemplates
  const stalledTemplates = new Promise((resolve) => {
    allowTemplates = resolve
  })
  const initialLoad = '**/api/v1/templates'
  await oldPage.route(initialLoad, async (route) => {
    await stalledTemplates
    await route.continue()
  })
  await oldPage.goto(base)
  const concept = oldPage.locator('.workflow-strip').getByTitle('概念灵感', { exact: true })
  try {
    await concept.waitFor()
    assert.equal(
      await concept.isDisabled(),
      true,
      'Workflow card must not accept a click until /templates is ready',
    )
  } finally {
    allowTemplates()
  }
  await concept.click()
  await oldPage.unroute(initialLoad)
  assert.equal(await concept.getAttribute('aria-pressed'), 'true')
  const waitingDraft = oldPage.getByLabel('画面描述', { exact: true })
  await waitingDraft.fill('一座暖光照明的临时展亭')
  await oldPage
    .locator('.route-note')
    .getByText(/模拟生成/)
    .waitFor()
  const beforeModeChange = (await call('/creation/tasks')).length
  const settings = await action('PUT', '/settings', () => click('确认保存'))
  assert.equal(settings.mock_mode, false)
  const [declined] = await Promise.all([
    oldPage.waitForResponse(
      (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/v1/tasks',
    ),
    click('生成图像', oldPage),
  ])
  assert.equal(declined.status(), 409)
  assert.equal((await declined.json()).error.code, 'GENERATION_ROUTE_CHANGED')
  await oldPage
    .getByText(/本次未提交/)
    .first()
    .waitFor()
  await oldPage
    .locator('.route-note')
    .getByText(/RunningHub WF1/)
    .waitFor()
  assert.equal(await waitingDraft.inputValue(), '一座暖光照明的临时展亭')
  assert.equal((await call('/creation/tasks')).length, beforeModeChange)
  await capture('changed-route', oldPage)
  await designer.close()
  console.log(
    '✓ Stale mock tab cannot submit to a newly enabled paid workflow, shows fresh cost and keeps its draft',
  )
  await action('POST', '/settings/test-runninghub', () => click('测试连接'))
  await text('RunningHub 账户连接正常 · 积分 0')
  await click('工作流绑定')
  await pick('执行渠道', 'RunningHub 应用')
  await fill('RunningHub ID', 'fixture-webapp')
  await click('添加映射')
  await fill('节点 ID 1', '12')
  await fill('节点字段 1', 'image')
  await saveBindings()
  await chooseFlow('白模转效果图')
  let release
  const blocked = new Promise((resolve) => {
    release = resolve
  })
  const uploadPattern = '**/api/v1/assets/upload'
  await p.route(uploadPattern, async (route) => {
    await blocked
    await route.continue()
  })
  const uploading = addImage('白模图', style)
  try {
    await b('正在添加图片').waitFor()
    assert.ok(await b('正在添加图片').isDisabled())
    assert.ok(await b('添加白模图').isDisabled())
  } finally {
    release()
  }
  const webImage = await uploading
  await p.unroute(uploadPattern)
  const webapp = await task()
  assert.equal(webapp.execution_mode, 'runninghub_webapp')
  assert.deepEqual(webapp.inputs, { base_image_asset_id: webImage.id })
  assert.ok((await upstream()).includes('workflow:fixture-webapp'))
  await click('返回自由创作')
  await click('设置')
  await click('工作流绑定')
  await click('填入内置配置')
  assert.ok((await saveBindings()).builtin_routing)
  console.log('✓ RunningHub web app with a single custom image binding')
  await click('商业生图模型')
  await click('添加渠道')
  await fill('展示名称', '本地试验模型')
  await fill('接口根地址', 'https://fixture.invalid/v1')
  await fill('模型名称', 'fixture-image')
  await fill('API Key', 'fixture-secret-model')
  const created = p.waitForResponse.bind(p)
  const [modelResponse] = await Promise.all([
    created((r) => r.request().method() === 'PUT' && r.url().includes('/models/')),
    click('保存渠道'),
  ])
  const model = (await modelResponse.json()).data
  assert.ok(model.is_configured)
  const editModel = () =>
    p.locator('.model-row').filter({ hasText: '本地试验模型' }).locator('.channel-name').click()
  const testModel = () => action('POST', '/models/' + model.id + '/test', () => click('测试连接', dialog))
  await editModel()
  assert.equal(await field('API Key').inputValue(), '')
  await testModel()
  await click('关闭', dialog)
  console.log('✓ Saved and tested model, RunningHub, LLM and optimizer using offline providers')

  // No setting below can call a real service, see fixture_server.py.
  await toCreate()
  await click('重置当前参数')
  await prompt.fill('自由创作使用本机路由')
  const cliTask = await task()
  assert.equal(cliTask.execution_mode, 'local_cli')
  assert.equal(cliTask.model_id, 'cli_codex')
  await prompt.fill('展台方案双候选')
  const pending = await task(stream, 'failed')
  assert.equal(pending.candidate_count, 2)
  await click('选择成图')
  await click('稍后再选')
  await count('.toast:has-text("张待选片")', 0)
  await click('选择成图')
  const candidates = p.locator('.result-choices button[aria-pressed]')
  await candidates.nth(1).click()
  await count('dialog.choice-dialog .toast', 0)
  await click('检查候选 1 原图')
  await waitFor('.preview-dialog')
  await p.keyboard.press('Escape')
  await count('dialog.preview-dialog', 0)
  assert.equal(await candidates.nth(1).getAttribute('aria-pressed'), 'true')
  await capture('local-choice')
  const pickedResult = await action('POST', '/tasks/' + pending.id + '/choose', () => click('保存所选成图'))
  assert.equal(pickedResult.status, 'succeeded')
  assert.equal(pickedResult.output_assets[0].width, 321)
  await waitFor('.output-image img[src="' + pickedResult.output_assets[0].url + '"]')
  assert.equal((await upstream()).split('\n').filter((s) => s === 'cli:cli_codex').length, 2)
  console.log('✓ Pick a returned CLI candidate without resubmission')
  // Follow the preceding selection confirmation before starting new requests.
  await p.locator('.notices .toast').filter({ hasText: '已保存 1 张成图' }).click()
  await waitFor('#record-' + pending.id + ' .output-image')
  // Two delayed returns exercise the queue without sending real work.
  const fullSize = p.viewportSize()
  await p.setViewportSize({ width: 1280, height: 720 })
  for (const scene of ['浅蓝展墙', '橙色指示牌']) {
    await unfold()
    await prompt.fill('等待验收 · ' + scene + '。保留居中视角，顶部保持简洁，给后期标题留出空间。')
    await action('POST', '/tasks', () => click('生成图像'))
    await waitFor('button.reopen-composer')
  }
  await click('生成中', p.locator('.history-tabs'))
  const receipts = p.locator('.finished-strip')
  await receipts.locator('.more-receipts').waitFor()
  await waitFor('.history-group .asset-actions .send-board')
  await count('.history-group', 1)
  assert.equal(await p.locator('.notices .toast').filter({ hasText: '看结果' }).count(), 0)
  for (const [width, height] of [
    [1920, 1080],
    [1470, 796],
    [1458, 727],
    [1366, 768],
    [1280, 720],
    [1280, 640],
    [1024, 600],
    [1024, 700],
    [820, 720],
    [768, 768],
    [390, 844],
    [375, 720],
    [320, 670],
  ]) {
    await p.setViewportSize({ width, height })
    // Read a single layout frame: responsive grids may be reflowing after a resize.
    await p.waitForFunction(([w, h]) => innerWidth === w && innerHeight === h, [width, height])
    await p.evaluate(async () => {
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    })
    const [box, actionBox, receipt, tabs] = await p.evaluate(() =>
      ['.browse', '.history-group .asset-actions', '.finished-strip', '.history-tabs'].map((s) =>
        document.querySelector(s).getBoundingClientRect().toJSON(),
      ),
    )
    assert.ok(receipt.x >= 0 && receipt.x + receipt.width <= width, 'Receipts stay inside the window')
    assert.equal(await p.locator('.browse').evaluate((el) => el.scrollWidth <= el.clientWidth), true)
    assert.ok(
      actionBox.y + actionBox.height <= box.y + box.height,
      'Show full toolbar at ' +
        width +
        ' × ' +
        height +
        ', fits by ' +
        (box.y + box.height - actionBox.y - actionBox.height),
    )
    if (width >= 800) {
      assert.ok(
        Math.abs(receipt.y - tabs.y) < 1,
        `Receipt should not shift artwork at ${width} × ${height} (receipt y=${receipt.y}, tabs y=${tabs.y})`,
      )
    }
    if (width === 1280 && height === 720) await capture('history-receipts')
  }
  await p.setViewportSize(fullSize)
  await click('另有 1 条任务结果')
  const secondary = p.locator('.receipt-list .menu-item')
  const alt = (await secondary.innerText()).includes('浅蓝展墙') ? '浅蓝展墙' : '橙色指示牌'
  await secondary.click()
  await waitFor('.history-tabs button[aria-pressed=true]:has-text("全部")')
  const target = p.locator('.history-group').filter({ hasText: alt })
  await until(
    async () =>
      target.evaluate((el) => {
        const rect = el.getBoundingClientRect(),
          clip = el.closest('.browse').getBoundingClientRect()
        return rect.top >= clip.top - 1 && rect.top < clip.top + 200
      }),
    Boolean,
    'Locate selected receipt',
  )
  await count('.receipt-main', 0)
  console.log(
    '✓ Two queue completions, inline receipts, no duplicate toast and visible actions at laptop heights',
  )
  await unfold()
  await pick('选择生成模型', '本地试验模型')
  await prompt.fill('自由创作直连商业渠道')
  const paidShape = await task()
  assert.equal(paidShape.execution_mode, 'model_api')
  assert.equal(paidShape.model_id, model.id)
  const runWorkflow = async (code) => {
    const t = await task()
    assert.equal(t.workflow_code, code)
    assert.equal(t.execution_mode, 'runninghub_workflow')
    assert.equal(t.runninghub_id, 'fixture-' + code)
    return t
  }
  for (const protocol of ['OpenAI Chat 图片', 'Gemini 原生', 'OpenAI Images']) {
    await click('设置')
    await click('商业生图模型')
    await editModel()
    await pick('协议类型', protocol)
    const updated = await action('PUT', '/models/' + model.id, () => click('保存渠道'))
    assert.equal(updated.api_key, model.api_key)
    await editModel()
    await testModel()
    await click('关闭', dialog)
    if (protocol === 'OpenAI Images') break
    await toCreate()
    await prompt.fill('图像协议测试 ' + protocol)
    const result = await task()
    assert.equal(result.model_id, model.id)
  }
  assert.ok((await upstream()).includes('/models/fixture-image:generateContent'))
  console.log('✓ OpenAI Images, OpenAI Chat and native Gemini image protocols')
  await chooseFlow('概念灵感')
  await click('示例描述')
  const wf1Runs = async () => (await upstream()).split('\n').filter((s) => s === 'workflow:fixture-WF1').length
  const runsBefore = await wf1Runs()
  await prompt.fill('夏天的旧书市集，一本摊开的书，橙黄色的海报底图')
  const untranslatedWF1 = await task(stream, 'failed')
  assert.equal(untranslatedWF1.error_code, 'WF1_ENGLISH_REQUIRED')
  assert.equal(await wf1Runs(), runsBefore)
  await prompt.fill('An open book at a summer book market, warm orange poster background')
  await runWorkflow('WF1')
  assert.equal(await wf1Runs(), runsBefore + 1)
  await addImage('参考图', style)
  await field('重绘幅度').waitFor()
  assert.equal(await b('16:10').count(), 0)
  const inspired = await runWorkflow('WF1B')
  assert.equal(inspired.inputs.denoise, 0.6)
  assert.ok(!('aspect_ratio' in inspired.inputs))
  await chooseFlow('透明底素材')
  await prompt.fill('橙色的图书馆标识')
  await pick('素材风格', '极简线条')
  await runWorkflow('WF2')
  await chooseFlow('改图与放大')
  await addImage('待处理原图', style)
  await count('.ref-thumb', 1)
  await prompt.fill('把天花板换成拉丝不锈钢')
  await runWorkflow('WF4A')
  await pick('调整方式', '高清放大')
  await pick('目标清晰度', '4K')
  assert.equal(await prompt.count(), 0)
  const upscaled = await runWorkflow('WF4B')
  assert.ok(!('prompt' in upscaled.inputs))
  await chooseFlow('白模转效果图')
  await waitFor('.ref-thumb img[src="' + webImage.url + '"]')
  await click('重置当前参数')
  const longReviewPrompt = '保持白模结构与人物比例，用浅色木饰面和麻布渲染展厅。'.repeat(18).slice(0, 475)
  await prompt.fill(longReviewPrompt)
  await addImage('白模或线稿图', 'public/templates/tool_white_model.jpg')
  await addImage('风格参考图', art)
  await count('.ref-thumb', 2)
  await pick('输出清晰度', '2K')
  await runWorkflow('WF3A')
  await pick('渲染引擎', 'Depth + Redux')
  await field('风格参考强度').waitFor()
  const white = await runWorkflow('WF3B')
  assert.ok(!('resolution' in white.inputs))
  const log = await upstream()
  for (const key of ['WF1', 'WF1B', 'WF2', 'WF3A', 'WF3B', 'WF4A', 'WF4B'])
    assert.ok(log.split('\n').includes('workflow:fixture-' + key))
  assert.ok(log.includes('cli:cli_codex'))
  assert.ok(log.includes('/v1/images/generations'))
  console.log('✓ Automatic and explicit routes and all seven dynamic RunningHub branches')

  const newest = p.locator('.history-group').first()
  await click('存为风格模板', newest)
  await fill('模板名称', '雾光美术馆')
  const submitted = await action('POST', '/vault/submissions', () => click('提交审批'))
  assert.equal(submitted.submission_type, 'template')
  assert.equal(submitted.reference_assets.length, 2)
  await role('设计总监')
  await click('审批')
  await waitFor('.review-edit')
  const frame = p.locator('.review-main')
  const originalRect = await frame.boundingBox()
  await click('展开全文')
  await count('dialog[open]', 0)
  assert.equal(await p.locator('.review-side .prompt-open p').textContent(), longReviewPrompt)
  assert.deepEqual(await frame.boundingBox(), originalRect)
  await p.locator('.review-side .prompt-open p').evaluate((node) => node.scrollIntoView({ block: 'end' }))
  await capture('long-review')
  const decision = await b('通过并上线模板').boundingBox()
  assert.ok(decision.y >= 0 && decision.y + decision.height <= p.viewportSize().height)
  await p.keyboard.press('Escape')
  await count('.review-side .prompt-open', 0)
  console.log('✓ Read long review briefs while the image and decision stay visible, Escape restores the form')
  const classified = await action('POST', '/vault/submissions/' + submitted.id + '/reclassify', () =>
    click('重新归类'),
  )
  assert.equal(classified.ai_classified, true)
  await click('平面设计')
  await click('空间设计')
  await pick('二级分类', '材质灯光参考')
  await fill('作品标签', '灯光，灯光，室内')
  assert.equal(await b('通过并上线模板').isDisabled(), true)
  await fill('作品标签', '灯光，混凝土，悬挂装置，光影')
  await fill('模板名称', '雾光展厅')
  await click('列表')
  await text('本机草稿')
  await p.reload()
  await text('本机草稿')
  await p.locator('.review-table button').filter({ hasText: '雾光展厅' }).click()
  assert.equal(await field('作品标签').inputValue(), '灯光，混凝土，悬挂装置，光影')
  await text('已手动调整')
  const approved = await review(submitted, true, true)
  assert.equal(approved.sub_category, '材质灯光参考')
  assert.equal(approved.preset_name, '雾光展厅')
  assert.equal(approved.tags.length, 4)
  assert.ok(approved.linked_preset_id)
  await toCreate()
  await click('团队模板')
  await count('.style-card', 1)
  const used = await action('POST', '/style-presets/' + approved.linked_preset_id + '/use', () =>
    click('雾光展厅'),
  )
  assert.equal(used.reference_assets.length, 1)
  await count('.ref-thumb', 1)
  assert.equal(await prompt.inputValue(), white.inputs.prompt)
  assert.ok(await b('添加白模或线稿图').isVisible())
  assert.ok((await b('渲染引擎').innerText()).includes('Depth + Redux'))
  await click('资产库')
  await click('我的申请')
  await text('当前没有申请', dialog)
  await click('关闭', dialog)
  await role('系统管理员')
  await click('我的申请')
  await waitFor('.request-entry')
  await b('查看原作', dialog).first().click()
  await waitFor('.vault-info')
  await click('关闭', dialog)
  await click('关闭', dialog)
  await click('空间设计')
  await click('材质灯光参考')
  await count('.vault-work', 1)
  await fill('搜索提示词、标签或作者', '悬挂装置')
  await p.locator('.work-cover').first().click()
  await count('.vault-info .recipe-refs button', 2)
  const detail = await dialog.elementHandle()
  await p.locator('.vault-info .recipe-refs button').first().click()
  await waitFor('.preview-dialog')
  await click('关闭', dialog)
  // A delayed gallery search used to unmount the dialog between mouse
  // down and click, losing the download. Hold the menu past the debounce.
  await click('更多作品操作', dialog)
  await b('下载原图', dialog).waitFor()
  await p.waitForTimeout(300)
  assert.equal(await detail.evaluate((d) => d.isConnected), true)
  assert.equal(await b('下载原图', dialog).isVisible(), true)
  await p.keyboard.press('Escape')
  assert.equal(await b('更多作品操作', dialog).isVisible(), true)
  const grab = async (label, id = approved.id) => {
    const footer = dialog.locator('.vault-actions')
    const offsets = await footer
      .locator(':scope > button:not(.full)')
      .evaluateAll((controls) => controls.map((b) => b.getBoundingClientRect().top))
    assert.ok(Math.max(...offsets) - Math.min(...offsets) < 4, 'all detail actions stay on one line')
    await click('更多作品操作', dialog)
    await b(label, dialog).waitFor()
    const [file, mark] = await Promise.all([
      p.waitForEvent('download'),
      action('POST', '/vault/items/' + id + '/track', () => click(label, dialog)),
    ])
    assert.ok(mark.ok)
    assert.ok(await file.path())
    return file
  }
  assert.ok((await grab('下载原图')).suggestedFilename().endsWith('.png'))
  const copy = await action('POST', '/vault/items/' + approved.id + '/import-to-project', () =>
    click('做同款', dialog),
  )
  assert.equal(copy.reference_assets.length, 2)
  await count('.ref-thumb', 2)
  assert.equal(await prompt.inputValue(), white.inputs.prompt)
  assert.equal(copy.asset.project_id, stream)
  console.log(
    '✓ Style approval, tag validation, recipe refs, style-only use, download tracking and full remix',
  )

  await click('资产库')
  const intake = p.locator('.vault input[type=file]')
  let referencePosts = 0
  p.on('request', (req) => {
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/vault/uploads')) referencePosts++
  })
  await intake.setInputFiles({ name: '打不开的图片.png', mimeType: 'image/png', buffer: Buffer.from('bad') })
  await text('图片无法预览，请检查文件', dialog)
  assert.ok(await b('提交审批', dialog).isDisabled())
  await click('取消', dialog)
  await intake.setInputFiles(style)
  await b('提交审批 · 1 张', dialog).waitFor()
  await p.keyboard.press('Escape')
  await count('.upload-review', 0)
  await intake.setInputFiles([style, 'public/templates/white_model.jpg'])
  await b('提交审批 · 2 张', dialog).waitFor()
  await capture('local-preview')
  await click('移除 white_model.jpg', dialog)
  await count('.upload-review img', 1)
  assert.equal(referencePosts, 0)
  const upload = await action('POST', '/vault/uploads', () => click('提交审批 · 1 张', dialog))
  assert.equal(referencePosts, 1)
  console.log('✓ Local reference previews, invalid files, cancel, batch removal and explicit submission')
  assert.equal(upload.source_type, 'local_upload')
  await review(upload)
  await click('资产库')
  await pick('作品来源', '本地参考图')
  await count('.vault-work', 1)
  await click('设为参考图')
  const asRef = await action('POST', '/vault/items/' + upload.id + '/import-to-project', () =>
    dialog.getByText('用这张图新建', { exact: true }).click(),
  )
  assert.equal(asRef.asset.project_id, stream)
  await waitFor('.ref-thumb img[src="' + asRef.asset.url + '"]')
  await p
    .locator('.studio-composer input[type=file]')
    .setInputFiles(
      ['wood_booth.jpg', 'white_model.jpg', 'tool_white_model.jpg', 'atrium_hanging_banner.jpg'].map(
        (f) => 'public/templates/' + f,
      ),
    )
  await count('.ref-thumb', 5)
  await click('添加参考图')
  assert.equal(await b('从电脑上传').isDisabled(), true)
  assert.equal(await b('从当前素材选择').isDisabled(), true)
  await p.keyboard.press('Escape')
  await click('资产库')
  await pick('作品来源', '本地参考图')
  await count('.vault-work', 1)
  const beforeLimit = (await call('/projects/creation_stream/assets')).length
  await click('设为参考图')
  await dialog.getByText(/参考图槽已满/).waitFor()
  assert.equal(await dialog.getByRole('button', { name: /追加到当前稿/ }).isDisabled(), true)
  assert.equal(await dialog.getByRole('button', { name: /用这张图新建/ }).isEnabled(), true)
  assert.equal((await call('/projects/creation_stream/assets')).length, beforeLimit)
  console.log('✓ Multi-upload and blocked use as reference before duplicating a full set of five')
  if (await p.locator('.reference-choice').isVisible()) await click('关闭', dialog)
  // The backend serves existing SVG assets but doesn't accept SVG via local uploads.
  const oldVector = await call('/vault/submissions', { asset_id: 'fixture-svg', submission_type: 'asset' })
  const vector = await review(oldVector)
  await click('资产库')
  await p.locator('.work-cover img[src="' + vector.url + '"]').click()
  assert.ok((await grab('下载 SVG', vector.id)).suggestedFilename().endsWith('.svg'))
  await click('更多作品操作', dialog)
  await click('下架作品', dialog)
  await action('DELETE', '/vault/items/' + vector.id, () => click('确认下架', dialog))
  await count('dialog', 0)
  const targetWork = p.locator('.vault-work').filter({ hasText: '雾光展厅' })
  await click('导入画布', targetWork)
  await click('新建画布项目', dialog)
  await fill('项目名称', '空间推敲')
  const [imported, project] = await Promise.all([
    action('POST', '/vault/items/' + approved.id + '/import-to-project', async () => {}),
    action('POST', '/projects', () => click('创建并导入')),
  ])
  const pid = project.id
  const canvasPath = '/projects/' + pid + '/canvas'
  const saved = () => call(canvasPath)
  assert.equal(imported.asset.project_id, pid)
  await count('.artboard', 1)
  const current = await saved()
  assert.equal(current.nodes[0].asset_id, imported.asset.id)
  console.log(
    '✓ Photo upload and use, existing SVG download, archive, create project and vault-to-canvas import',
  )

  const nodes = p.locator('.artboard')
  const drag = async (box, dx, dy) => {
    const x = box.x + box.width / 2,
      y = box.y + box.height / 2
    await p.mouse.move(x, y)
    await p.mouse.down()
    await p.mouse.move(x + dx, y + dy, { steps: 12 })
    await p.mouse.up()
  }
  await drag(await nodes.first().boundingBox(), -102, -68)
  const shifted = await until(saved, (d) => d.nodes[0].x < current.nodes[0].x - 60, 'drag autosave')
  await p.keyboard.press('Control+d')
  await count('.artboard', 2)
  await p.keyboard.press('Control+z')
  await count('.artboard', 1)
  await p.keyboard.press('Control+Shift+z')
  await count('.artboard', 2)
  await click('网格整理')
  await click('适应画布')
  const sized = await until(saved, (d) => d.nodes.length === 2, 'grid autosave')
  assert.ok(sized.revision > shifted.revision)
  assert.notEqual(sized.nodes[0].x, sized.nodes[1].x)
  await nodes.first().click()
  await click('更多图层操作')
  await click('重命名图层')
  await field('图层名称').click()
  await fill('图层名称', '雾光展厅 · 第一版')
  await click('保存名称')
  await count('.artboard.picked', 1)
  await until(saved, (d) => d.nodes[0].title === '雾光展厅 · 第一版', 'rename via dialog')
  await click('更多图层操作')
  const edited = await action('PATCH', '/projects/' + pid, () => click('设为项目封面'))
  assert.equal(edited.cover_asset_id, imported.asset.id)
  await click('团队模板')
  const usedInProject = await action('POST', '/style-presets/' + approved.linked_preset_id + '/use', () =>
    p.locator('.board-styles .menu-item').first().click(),
  )
  assert.equal(usedInProject.reference_assets[0].asset.project_id, pid)
  await count('.board-composer .ref-thumb', 1)
  await waitFor('.board-composer .anchor-summary img[src="' + imported.asset.url + '"]')
  assert.equal(await prompt.inputValue(), white.inputs.prompt)
  await click('收起创作面板')
  await click('局部涂抹')
  await waitFor('.mask-dialog canvas')
  const mask = p.locator('.mask-dialog canvas')
  const box = await mask.boundingBox()
  assert.ok(box.width > 10 && box.height > 10)
  await drag(box, box.width / 8, box.height / 5)
  await p.keyboard.press('Control+z')
  assert.equal(await b('撤销笔画').isDisabled(), true)
  await p.keyboard.press('Control+Shift+z')
  assert.equal(await b('撤销笔画').isDisabled(), false)
  await click('青色')
  // Reading canvas alpha cannot detect a stale, opaque compositor backing.
  const patch = () =>
    p.screenshot({ clip: { x: Math.floor(box.x) + 8, y: Math.floor(box.y) + 8, width: 12, height: 12 } })
  const clearCorner = await patch()
  await p.keyboard.press('m')
  assert.equal(await b('黑白').getAttribute('aria-pressed'), 'true')
  await p.keyboard.press('m')
  assert.equal(await b('青色').getAttribute('aria-pressed'), 'true')
  assert.ok(
    clearCorner.equals(await patch()),
    'An untouched area should look identical after checking a mask',
  )
  await p.keyboard.press('e')
  assert.equal(await b('橡皮擦').getAttribute('aria-pressed'), 'true')
  await mask.click({ position: { x: box.width / 2, y: box.height / 2 } })
  const alphaAtCenter = () =>
    mask.evaluate((el) => el.getContext('2d').getImageData(el.width / 2, el.height / 2, 1, 1).data[3])
  assert.equal(await alphaAtCenter(), 0)
  await click('撤销笔画')
  assert.equal(await alphaAtCenter(), 255)
  await click('清空遮罩')
  await click('应用遮罩')
  await text('请先涂抹需要修改的区域。')
  await click('撤销笔画')
  const [savedMask] = await Promise.all([p.waitForEvent('download'), click('下载遮罩 PNG')])
  assert.ok(savedMask.suggestedFilename().endsWith('.png'))
  const png = await action('POST', '/assets/upload', () => click('应用遮罩'))
  assert.equal(png.kind, 'mask')
  assert.equal(png.parent_asset_id, imported.asset.id)
  assert.equal(png.width, imported.asset.width)
  assert.equal(png.height, imported.asset.height)
  assert.equal(png.mime_type, 'image/png')
  // Decode the file returned by the backend to verify mask polarity, not just metadata.
  const pixels = await p.evaluate(async (url) => {
    const img = new Image()
    img.src = url
    await img.decode()
    const canvas = document.createElement('canvas')
    canvas.width = img.naturalWidth
    canvas.height = img.naturalHeight
    const ctx = canvas.getContext('2d')
    ctx.drawImage(img, 0, 0)
    const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data)
    return [pixel(0, 0), pixel(canvas.width / 2, canvas.height / 2)]
  }, png.url)
  assert.deepEqual(pixels, [
    [0, 0, 0, 255],
    [255, 255, 255, 255],
  ])
  await prompt.fill('将选中区域改成木纹')
  // Read the three rectangles from the same frame. The inspector's exit and
  // ResizeObserver update can happen between async locator calls.
  const [painted] = await Promise.all([
    task(pid),
    until(
      () =>
        p.evaluate(() => {
          const rect = (selector) => document.querySelector(selector)?.getBoundingClientRect()
          const stage = rect('.stage'),
            frames = [rect('.pending-frame'), rect('.artboard.picked')]
          if (!stage || frames.some((f) => !f) || document.querySelector('.board-composer')) return
          return {
            stage,
            frames,
            inside: frames.every(
              (r) => r.x >= stage.x && r.y >= stage.y && r.right <= stage.right && r.bottom <= stage.bottom,
            ),
          }
        }),
      (snapshot) => snapshot?.inside,
      'visible source and reserved area',
      1180,
    ),
  ])
  assert.equal(painted.inputs.mask_image_asset_id, png.id)
  assert.equal(painted.inputs.base_image_asset_id, imported.asset.id)
  assert.equal(painted.execution_mode, 'model_api')
  assert.ok((await upstream()).includes('image+mask'))
  const complete = await until(saved, (d) => d.nodes.length === 3, 'masked output')
  assert.equal(complete.edges.length, 1)
  assert.equal(complete.edges[0].source, complete.nodes[0].id)
  assert.equal(complete.edges[0].target, complete.nodes[2].id)
  await nodes.last().dblclick()
  await waitFor('.compare-handle')
  await click('关闭', dialog)
  console.log('✓ Real canvas revisions, drag, duplicate, undo, grid, cover, mask PNG and Images edit')

  // Another editor writes a remote version while the current page has an older base.
  const currentDoc = await saved()
  await call(
    canvasPath,
    {
      expected_revision: currentDoc.revision,
      viewport: currentDoc.viewport,
      edges: currentDoc.edges,
      nodes: currentDoc.nodes.map((n, i) => (i === 0 ? { ...n, title: '远端图层' } : n)),
    },
    'PUT',
  )
  await nodes.first().click()
  await p.keyboard.press('ArrowLeft')
  await text('版本冲突')
  await click('保存状态')
  await click('保留两份，合并到最新画布')
  const merged = await until(saved, (d) => d.nodes.length === 4, 'non-destructive merge')
  assert.equal(merged.nodes[0].title, '远端图层')
  assert.equal(merged.nodes[3].asset_id, merged.nodes[0].asset_id)
  await click('切换画布项目')
  await click('新建画布项目')
  await fill('项目名称', '另一个项目')
  const other = await action('POST', '/projects', () => click('创建画布'))
  await waitFor('.stage-empty')
  await count('.artboard', 0)
  await action('POST', '/assets/upload', () => p.locator('.board input[type=file]').setInputFiles(style))
  await count('.artboard', 1)
  const otherPath = '/projects/' + other.id + '/canvas'
  await checkGestures({ p, drag, click, count, action, until, saved: () => call(otherPath) })
  await click('创作记录')
  await click('已采用')
  await count('.output', 1)
  await click('送入画布')
  const sent = await action('POST', '/assets/upload', () =>
    dialog.getByText(other.name, { exact: false }).first().click(),
  )
  assert.equal(sent.project_id, other.id)
  await count('.artboard', 5)
  const withOrigin = await until(
    () => call(otherPath),
    (d) => d.nodes.length === 5,
    'studio to canvas',
  )
  assert.equal(withOrigin.nodes[4].origin_asset_id, originalAsset.id)
  await p.reload()
  await count('.artboard', 5)
  await nodes.last().dblclick()
  await waitFor('.compare-handle')
  await text(original, dialog)
  await click('关闭', dialog)
  await nodes.last().click()
  await click('空间换视角')
  await click('正立面全景')
  await p.locator('.board-composer').waitFor()
  assert.match(await p.locator('.board-composer .generate').getAttribute('aria-label'), /生成到画布/)
  await click('增加张数')
  const view = await task(other.id)
  assert.ok(view.inputs.prompt.includes('主立面中轴'))
  assert.equal(view.execution_mode, 'local_cli')
  assert.equal(view.parent_asset_id, sent.id)
  assert.equal(view.source_node_id, withOrigin.nodes[4].id)
  assert.equal(view.output_assets.length, 2)
  const withViews = await until(
    () => call(otherPath),
    (d) => d.nodes.length === 7,
    'two angles',
  )
  assert.equal(withViews.edges.filter((e) => e.source === withOrigin.nodes[4].id).length, 2)
  console.log('✓ Studio import, recipe and original comparison after reload, two linked angle outputs')
  await pick('切换画布项目', project.name)
  await count('.artboard', 4)
  const elsewhere = await until(
    () => call(otherPath),
    (d) => d.nodes.length === 7,
    'project isolation',
  )
  assert.ok(!merged.nodes.some((n) => n.asset_id === elsewhere.nodes[0].asset_id))
  assert.equal(p.url(), base + '/#/canvas/' + pid)
  await p.reload()
  await count('.artboard', 4)
  await click('画布项目')
  await p.goBack()
  await count('.artboard', 4)
  await p.goForward()
  await p.getByTitle(project.name, { exact: true }).click()
  await count('.artboard', 4)
  assert.deepEqual((await saved()).nodes, merged.nodes)
  await click('返回画布项目')
  await click('管理项目 ' + other.name)
  await click('删除项目')
  await action('DELETE', '/projects/' + other.id, () => click('永久删除', dialog))
  assert.equal((await call('/projects')).length, 1)
  console.log('✓ Conflict recovery, project isolation, reload, cross-project save and delete')

  await toCreate()
  await click('团队模板')
  await click('下架风格模板')
  await action('DELETE', '/style-presets/' + approved.linked_preset_id, () => click('下架模板', dialog))
  assert.equal((await call('/style-presets')).length, 0)
  assert.ok((await call('/vault/items')).some((x) => x.id === approved.id))
  await role('系统管理员')
  await click('设置')
  await click('商业生图模型')
  await click('删除 本地试验模型')
  await action('DELETE', '/models/' + model.id, () => click('删除渠道', dialog))
  assert.ok(!(await call('/models')).some((x) => x.id === model.id))
  console.log('✓ Template retired independently of assets and custom endpoint removed')
  await toCreate()
  await click('重置当前参数')
  // Lose both the POST response and its first reconciliation lookup. Retrying
  // the same draft should find the original task via client_request_id.
  const requests = []
  let suppressed = false,
    originalTask
  const submitPattern = '**/api/v1/tasks',
    listPattern = '**/api/v1/creation/tasks'
  await p.route(listPattern, (route) => {
    if (!suppressed) return route.continue()
    suppressed = false
    return route.abort('failed')
  })
  await p.route(submitPattern, async (route) => {
    requests.push(route.request().postDataJSON())
    if (requests.length !== 1) return route.continue()
    originalTask = (await (await route.fetch()).json()).data
    suppressed = true
    return route.abort('failed')
  })
  await prompt.fill('同一请求在响应丢失后重试')
  await click('生成图像')
  await p.locator('.form-error').filter({ hasText: '提交结果未知' }).waitFor()
  assert.equal(requests.length, 1)
  await prompt.fill('独立的另一张主视觉')
  const different = await task()
  assert.notEqual(different.id, originalTask.id)
  await p.reload()
  await waitFor('.reopen-composer')
  await unfold()
  await prompt.fill('同一请求在响应丢失后重试')
  const recovered = await task()
  assert.equal(recovered.id, originalTask.id)
  assert.equal(requests.length, 3)
  assert.equal(requests[0].client_request_id, requests[2].client_request_id)
  assert.equal(
    (await call('/creation/tasks')).filter((t) => t.client_request_id === recovered.client_request_id).length,
    1,
  )
  await p.unroute(listPattern)
  await p.unroute(submitPattern)
  console.log('✓ Lost-response retry after an intervening generation and a full page reload')
  await checkInterface({ page: p, base }, pid)
}
