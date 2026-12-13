import assert from 'node:assert/strict'

// Use the page's clipboard + drag event interfaces without writing to the OS clipboard.
export async function checkGestures({ p, drag, click, count, action, until, saved }) {
  const stage = p.locator('.stage'),
    nodes = p.locator('.artboard')
  const first = nodes.first()
  const initial = await until(saved, (data) => data.nodes.length === 1, 'initial upload')
  const withKey = async (key, fn) => {
    await p.keyboard.down(key)
    try {
      await fn()
    } finally {
      await p.keyboard.up(key)
    }
  }
  await first.click()
  await drag(await first.locator('[data-corner="se"]').boundingBox(), 80, 45)
  const resized = await until(saved, (data) => data.nodes[0].width > initial.nodes[0].width, 'resize saved')
  const aspect = (node) => node.width / node.height
  assert.ok(Math.abs(aspect(initial.nodes[0]) - aspect(resized.nodes[0])) < 0.00001)
  await withKey('Alt', async () => drag(await first.boundingBox(), 400, 0))
  await count('.artboard', 2)
  await click('适应画布')
  const multi = await until(saved, (data) => data.nodes.length === 2, 'alt copy')
  assert.equal(multi.nodes[1].asset_id, multi.nodes[0].asset_id)
  assert.notEqual(multi.nodes[1].id, multi.nodes[0].id)
  await first.click()
  await nodes.last().click({ modifiers: ['Shift'] })
  await count('.artboard.picked', 2)
  await nodes.last().click({ modifiers: ['Shift'] })
  await count('.artboard.picked', 1)
  await stage.evaluate((el) => {
    const clipboardData = new DataTransfer()
    el.dispatchEvent(new ClipboardEvent('copy', { clipboardData, bubbles: true, cancelable: true }))
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
    clipboardData.setData('text/plain', 'unrelated note')
    el.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }))
  })
  await count('.artboard', 3)
  await p.keyboard.press('Control+z')
  await count('.artboard', 2)
  await p.keyboard.press('Escape')
  await withKey('Space', async () => drag(await first.boundingBox(), 33, 31))
  const moved = await until(saved, (data) => data.viewport.y > multi.viewport.y + 25, 'space pan')
  assert.deepEqual(moved.nodes, multi.nodes)
  await first.hover()
  await p.mouse.wheel(0, -100)
  const zoom = await until(saved, (data) => data.viewport.zoom > moved.viewport.zoom, 'mouse wheel zoom')
  await p.keyboard.press('Control+1')
  await until(saved, (data) => data.viewport.zoom === 1 && data.revision > zoom.revision, '100% zoom')
  const importImage = async (eventName) =>
    action('POST', '/assets/upload', () =>
      stage.evaluate(async (el, name) => {
        const transfer = new DataTransfer()
        const surface = document.createElement('canvas')
        surface.width = 124
        surface.height = 66
        surface.getContext('2d').fillRect(0, 0, 90, 60)
        const blob = await new Promise((resolve) => surface.toBlob(resolve, 'image/png'))
        transfer.items.add(new File([blob], name + '.png', { type: 'image/png' }))
        const opts = { bubbles: true, cancelable: true }
        const ev =
          name === 'paste'
            ? new ClipboardEvent(name, { ...opts, clipboardData: transfer })
            : new DragEvent(name, { ...opts, dataTransfer: transfer, clientX: 120, clientY: 235 })
        el.dispatchEvent(ev)
      }, eventName),
    )
  const dropped = await importImage('drop')
  await count('.artboard', 3)
  const pasted = await importImage('paste')
  await count('.artboard', 4)
  const final = await until(saved, (data) => data.nodes.length === 4, 'file drop and paste')
  assert.equal(final.nodes[2].asset_id, dropped.id)
  assert.equal(final.nodes[3].asset_id, pasted.id)
  assert.notEqual(dropped.id, pasted.id)
  console.log('✓ Resize, Alt copy, Shift toggle, clipboard, space pan, wheel zoom, file drop and image paste')
}
