import assert from 'node:assert/strict'

export async function exerciseAgent({ page: p, base, call, until }) {
  const button = (name) => p.getByRole('button', { name, exact: true })
  const click = (name) => button(name).click()
  const panel = p.locator('.ag-panel')
  const editor = p.getByRole('textbox', { name: '给设计助手发消息' })
  const file = 'public/templates/kinetic_gradient_mesh.jpg'
  await call('/settings', { mock_mode: true }, 'PUT')
  const project = await call('/projects', { name: '设计助手画布' })
  const path = '/projects/' + project.id
  await p.setViewportSize({ width: 1440, height: 900 })
  await p.goto(base + '/#/settings/agent')
  if (!(await button('设计助手').count())) {
    await click('个人与角色')
    await click('系统管理员')
    await p.goto(base + '/#/settings/agent')
  }
  await p.getByLabel('API Key', { exact: true }).fill('app-fixture-offline')
  await click('保存更改')
  await click('测试连接')
  await p.getByText(/已连接 Frame Offline/).waitFor()
  await p.goto(base + '/#/canvas/' + project.id)
  await p.reload()
  await p.locator('.board>input[type=file]').setInputFiles(file)
  const artboard = p.locator('.artboard').first()
  await artboard.waitFor()
  await click('设计助手')
  await panel.locator('.ag-start').waitFor()
  await editor.fill('看看这张，给我两个建议。不要联网或出图。')
  await editor.press('Home')
  const box = await artboard.boundingBox()
  await artboard.click({ modifiers: ['Meta'], position: { x: box.width * 0.78, y: box.height * 0.79 } })
  await p.getByLabel('标记 1 说明').fill('更柔和')
  await panel.locator('input[type=file]').setInputFiles(file)
  await panel.locator('.ag-file img').waitFor()
  await click('发送消息')
  await panel.locator('.ag-response').waitFor()
  assert.ok(!(await panel.innerText()).includes('internal-marker'))
  await panel.locator('.ag-sources summary').click()
  assert.equal(await panel.locator('.ag-sources a').getAttribute('href'), 'https://example.org/test')
  const history = () => call(path + '/agent/messages')
  const turn = (await history())[0]
  assert.ok(turn.content.includes('【图 1 · 标记 1】'))
  const mark = turn.references[0].markers[0]
  assert.ok(Math.abs(mark.x - 0.78) < 0.03 && Math.abs(mark.y - 0.79) < 0.03)
  await p.reload()
  await click('在画布定位图 1 · 标记 1')
  await p.locator('.ag-pin').waitFor()
  await artboard.click()
  await editor.press('End')
  await p.keyboard.insertText('生成一张16:10的海报，先给出图计划')
  await editor.press('Enter')
  await click('核对计划 · 1 张')
  const tasks = () => call(path + '/tasks')
  assert.deepEqual(await tasks(), [])
  await click('确认模拟预览 · 1 张')
  await panel.getByText(/已提交模拟预览/).waitFor()
  await p.locator('.artboard').nth(1).waitFor({ timeout: 16000 })
  const results = await tasks()
  assert.equal(results.length, 1)
  assert.equal(results[0].execution_mode, 'mock')
  assert.equal(results[0].parent_asset_id, turn.references[0].asset_id)
  await until(
    () => call(path + '/canvas'),
    (r) => r.nodes.length === 2,
    'preview persisted on board',
  )
  await p.reload()
  await click('在画布查看')
  await click('重置当前对话')
  await click('清空本机对话')
  await panel.locator('.ag-start').waitFor()
  assert.deepEqual(await history(), [])
  assert.equal((await tasks()).length, 1)
  const window = await p.context().newPage()
  try {
    await verifyFreshWindow(window, base, call, until)
  } finally {
    await window.close()
  }
}

async function verifyFreshWindow(p, base, call, until) {
  const panel = p.locator('.ag-panel')
  const editor = p.getByRole('textbox', { name: '给设计助手发消息' })
  const fresh = await call('/projects', { name: '独立新画布' })
  await p.goto(base + '/?assistant=1#/canvas/' + fresh.id)
  await panel.locator('.ag-start').waitFor()
  const chatPattern = '**/projects/' + fresh.id + '/agent/chat'
  await p.route(chatPattern, (route) =>
    route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"不要展示未校验的片段"}\n\n',
    }),
  )
  await editor.fill('暂存这条需求')
  await editor.press('Enter')
  await panel.locator('.ag-failure').waitFor()
  assert.equal(await editor.textContent(), '暂存这条需求')
  assert.ok(!(await panel.innerText()).includes('不要展示未校验的片段'))
  assert.deepEqual(await call('/projects/' + fresh.id + '/agent/messages'), [])
  await p.unroute(chatPattern)
  await p.getByRole('button', { name: '关闭错误', exact: true }).click()
  for (const [width, height] of [
    [320, 740],
    [390, 844],
    [820, 800],
    [1280, 720],
  ]) {
    await p.setViewportSize({ width, height })
    await until(
      () =>
        p.evaluate(() =>
          ['.board-bar', '.ag-panel', '.ag-compose', '.ag-edit', '.ag-log'].every((sel) => {
            const el = document.querySelector(sel)
            return (
              el &&
              el.clientWidth > 0 &&
              el.scrollWidth <= el.clientWidth + 2 &&
              el.getBoundingClientRect().right <= innerWidth + 1
            )
          }),
        ),
      Boolean,
      'chat fits ' + width,
    )
  }
  console.log(
    '✓ Canvas design assistant, local attachment, marker, persisted conversation, preview confirmation, reset and responsive sizes',
  )
}
