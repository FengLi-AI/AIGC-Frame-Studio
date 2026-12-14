import assert from 'node:assert/strict'
import { once } from 'node:events'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { chromium } from 'playwright-core'
import { build } from 'vite'
import { exercise } from './scenarios.mjs'
import { exerciseAgent } from './agent.mjs'

const temp = await mkdtemp(resolve('node_modules/.astra-test-'))
await build({ build: { outDir: join(temp, 'ui'), emptyOutDir: true }, logLevel: 'warn' })
const python = process.env.ASTRA_PYTHON || resolve('../backend/.venv/bin/python')
const child = spawn(python, ['-B', 'tests/fixture_server.py'], {
  env: { ...process.env, TMPDIR: temp, ASTRA_FIXTURE_DIR: temp, PYTHONDONTWRITEBYTECODE: '1' },
  stdio: ['ignore', 'pipe', 'inherit'],
})
let browser,
  page,
  failed = false
const stopped = once(child, 'exit').catch(() => {})
process.once('SIGINT', () => child.kill('SIGTERM'))
try {
  const port = Number(
    await Promise.race([
      once(child.stdout, 'data').then(([chunk]) => String(chunk).trim()),
      stopped.then(() => {
        throw new Error('Test service did not start. Verify ASTRA_PYTHON and dependencies.')
      }),
    ]),
  )
  assert.ok(Number.isInteger(port) && port > 0 && port !== 8000)
  const base = 'http://127.0.0.1:' + port
  const call = async (path, body, method = body ? 'POST' : 'GET') => {
    const response = await fetch(base + '/api/v1' + path, {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Actor-Role': 'admin', 'X-Actor-Name': 'Fixture' },
      body: JSON.stringify(body),
    })
    const envelope = await response.json()
    assert.equal(envelope.ok, true, path + ' ' + JSON.stringify(envelope.error))
    return envelope.data
  }
  async function until(read, condition, label = 'condition', timeout = 13000) {
    let last
    const end = Date.now() + timeout
    do {
      last = await read()
      if (condition(last)) return last
      await wait(70)
    } while (Date.now() < end)
    throw new Error('Timed out waiting for ' + label + ' (' + JSON.stringify(last)?.slice(0, 380) + ')')
  }
  const health = await until(() => call('/health').catch(() => null), Boolean, 'isolated local service')
  assert.equal(health.mode, 'mock')
  const schema = await (await fetch(base + '/openapi.json')).json()
  const operations = Object.entries(schema.paths).flatMap(([path, verbs]) =>
    Object.keys(verbs).map((method) => ({
      key: method.toUpperCase() + ' ' + path,
      match: new RegExp('^' + method.toUpperCase() + ' ' + path.replace(/\{[^}]+\}/g, '[^/]+') + '$'),
    })),
  )
  const exercised = new Set(),
    errors = []
  browser = await chromium.launch({
    channel: process.env.ASTRA_CHROME_CHANNEL || 'chrome',
    headless: true,
    env: { ...process.env, TMPDIR: temp },
    args: ['--no-first-run', '--disable-background-networking'],
  })
  const context = await browser.newContext({
    viewport: { width: 1440, height: 900 },
    locale: 'zh-CN',
    acceptDownloads: true,
    reducedMotion: 'reduce',
  })
  await context.route('**/*', (route) => {
    const url = new URL(route.request().url())
    if (url.origin === base || url.protocol === 'blob:' || url.protocol === 'data:') return route.continue()
    errors.push('Unexpected browser request ' + url.origin)
    return route.abort()
  })
  context.on('response', (response) => {
    const url = new URL(response.url())
    if (!url.pathname.startsWith('/api/v1/')) return
    const key = response.request().method() + ' ' + url.pathname
    const op = operations.find((o) => o.match.test(key))
    if (!op) errors.push('Unknown endpoint ' + key)
    if (response.status() === 409 && key.endsWith('/canvas')) return
    if (!response.ok() && response.status() !== 304) errors.push(key + ' ' + response.status())
    else if (op) exercised.add(op.key)
  })
  context.on('page', (p) => {
    p.setDefaultTimeout(9500)
    p.on('pageerror', (error) => errors.push(error.message))
    p.on('dialog', (dialog) => dialog.dismiss())
  })
  page = await context.newPage()
  await page.goto(base)
  await page.locator('.workflow-strip').waitFor()
  const upstream = async () => readFile(join(temp, 'external.txt'), 'utf8')
  await exercise({ page, call, until, upstream, base, context })
  await exerciseAgent({ page, call, until, base })
  assert.deepEqual(errors, [])
  const missed = operations.filter((o) => !exercised.has(o.key)).map((o) => o.key)
  console.log('Browser exercised ' + exercised.size + ' / ' + operations.length + ' public API operations')
  assert.deepEqual(missed, [])
} catch (e) {
  failed = true
  if (page && !page.isClosed()) {
    await page.screenshot({ path: join(temp, 'failure.png'), animations: 'disabled' }).catch(() => {})
    console.error(
      (
        await page
          .locator('body')
          .innerText()
          .catch(() => '')
      ).slice(-1100),
    )
  }
  console.error('Fixture retained for diagnosis in ' + temp)
  throw e
} finally {
  await browser?.close()
  child.kill('SIGTERM')
  await stopped
  if (!failed) await rm(temp, { force: true, recursive: true })
}
