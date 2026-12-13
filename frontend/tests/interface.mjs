import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'

// Browser tests cover common regressions. They supplement visual inspection and
// keyboard testing and cannot establish WCAG conformance on their own.
export async function checkInterface({ page, base }, pid) {
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = (name) => button(name).click()
  const see = (selector) => page.locator(selector).first().waitFor()
  const audit = async (name) => {
    await page.evaluate(async () => {
      await document.fonts.ready
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      await Promise.allSettled(
        document
          .getAnimations()
          .filter((a) => a.effect?.getComputedTiming().iterations === 1)
          .map((a) => a.finished),
      )
    })
    const violations = await page.evaluate(async () => {
      const report = await window.axe.run(document, {
        runOnly: { type: 'tag', values: ['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'] },
      })
      return report.violations.map((v) => ({ rule: v.id, targets: v.nodes.map((n) => n.target).slice(0, 3) }))
    })
    assert.deepEqual(violations, [], name)
  }
  const fits = async (selectors) => {
    const overflowing = await page
      .locator(selectors)
      .evaluateAll((els) =>
        els.filter((el) => el.clientWidth && el.scrollWidth - el.clientWidth > 2).map((el) => el.className),
      )
    assert.deepEqual(overflowing, [], selectors)
  }
  await click('创作台')
  await page.addScriptTag({ path: 'node_modules/axe-core/axe.min.js' })
  await see('.workflow-strip')
  await audit('light studio')
  await click('个人与角色')
  await click('深色')
  await page.keyboard.press('Escape')
  await audit('dark studio')
  await page.keyboard.press('Control+k')
  await see('input[placeholder="查找项目、工作流与操作"]')
  assert.equal(await page.locator('input:focus').count(), 1)
  await page.keyboard.insertText('创作')
  await page.keyboard.press('ArrowDown')
  await page.getByRole('option', { selected: true, name: /创作记录/ }).waitFor()
  await page.keyboard.press('Enter')
  await see('.history')
  await see('.output-image')
  await audit('history')
  await click('设置')
  await click('工作流绑定')
  await see('.binding-choices')
  await audit('bindings')
  await click('资产库')
  await see('.work-grid')
  await audit('gallery')
  await click('审批')
  await click('已通过')
  await see('.review-side')
  await audit('review')
  await click('画布项目')
  await see('.project-open')
  await audit('project picker')
  await page.locator('.project-open').first().click()
  await see('.artboard')
  await audit('board')
  for (const [width, height] of [
    [320, 740],
    [390, 844],
    [768, 1024],
    [820, 800],
    [1280, 720],
    [1440, 900],
    [1920, 1080],
  ]) {
    await page.setViewportSize({ width, height })
    await click('创作台')
    await see('.workflow-strip')
    await fits(
      '.mast,.studio,.browse,.library-bar,.style-grid,.workflow-strip,.composer,.compose-fields,.composer-foot',
    )
    if (width <= 780) {
      await see('.studio-composer textarea')
      await fits('.write-card,.quick-tools,.studio-composer,.writing')
      await click('画幅比例')
      await see('.option-aspect_ratio')
      await page.keyboard.press('Escape')
    }
    await click('画布项目')
    await page.locator('.project-open').first().click()
    await see('.artboard')
    await fits('.board-bar,.dock,.zoom-dock,.board-work')
    if (width === 390) {
      await page.locator('.artboard').first().click()
      await click('局部涂抹')
      await see('.mask-dialog canvas')
      await audit('mobile mask editor')
      await page.keyboard.press('Escape')
    }
  }
  await click('个人与角色')
  await click('普通同事')
  await page.goto(base + '/#/review')
  await see('.vault-toolbar')
  assert.equal(await button('审批').count(), 0)
  await page.goto(base + '/#/settings/llm')
  await see('.cli-row')
  assert.equal(await button('通用大模型').count(), 0)
  await page.goto(base + '/#/canvas/' + pid)
  await see('.artboard')
  await wait(80)
  console.log('✓ Keyboard, light and dark accessibility checks, seven screen sizes and protected links')
}
