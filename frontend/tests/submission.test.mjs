import assert from 'node:assert/strict'
import test from 'node:test'
import { ApiError } from '../src/api.ts'
import { submitOnce } from '../src/studio/submission.ts'

const draft = (id, pid = 'studio') => ({
  project_id: pid,
  template_id: 'free_create',
  client_request_id: id,
  inputs: { prompt: '私人设计方案', batch_size: 1 },
})
const offline = async () => {
  throw new Error('offline')
}

test('uncertain calls preserve individual IDs even if localStorage is not available', async () => {
  globalThis.localStorage = {
    setItem: () => {
      throw new Error('private')
    },
    getItem: () => {
      throw new Error('private')
    },
  }
  const body = draft('first')
  await assert.rejects(submitOnce(body, { submit: offline, tasks: offline }), /提交结果未知/)
  const saved = await submitOnce(
    { ...draft('second'), inputs: { batch_size: 1, prompt: '私人设计方案' } },
    { submit: async (x) => x },
  )
  assert.equal(saved.client_request_id, 'first')
  const next = await submitOnce(draft('new'), { submit: async (x) => x })
  assert.equal(next.client_request_id, 'new')
})

test('a successful lookup reconciles the lost response and removes its private receipt', async () => {
  const map = new Map()
  globalThis.localStorage = {
    setItem: (key, value) => map.set(key, value),
    getItem: (k) => map.get(k),
    removeItem: (k) => map.delete(k),
  }
  const original = draft('lookup')
  const result = await submitOnce(original, {
    submit: async () => {
      assert.equal(map.size, 1)
      assert.ok(!JSON.stringify([...map.entries()]).includes(original.inputs.prompt))
      throw new ApiError('timeout', 'TIMEOUT', 408)
    },
    tasks: async () => [draft('other'), original],
  })
  assert.equal(result, original)
  assert.equal(map.size, 0)
})

test('validation is final and active calls lock only their own project', async () => {
  const wrong = draft('wrong')
  await assert.rejects(
    submitOnce(wrong, {
      submit: async () => {
        throw new ApiError('invalid', 'INVALID_INPUT', 422)
      },
    }),
    /invalid/,
  )
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  const task = submitOnce(draft('correct'), {
    submit: async (x) => {
      await gate
      return x
    },
  })
  await assert.rejects(submitOnce(draft('duplicate')), /正在提交/)
  const other = await submitOnce(draft('other', 'other-project'), { submit: async (x) => x })
  assert.equal(other.client_request_id, 'other')
  release()
  assert.equal((await task).client_request_id, 'correct')
})

test('an updated cost hint does not discard an uncertain earlier request id', async () => {
  const old = {
    ...draft('first-click', 'switching'),
    expected_route: { execution_mode: 'mock', target_id: null },
  }
  await assert.rejects(submitOnce(old, { submit: offline, tasks: offline }), /提交结果未知/)
  const next = await submitOnce(
    {
      ...draft('next-click', 'switching'),
      expected_route: { execution_mode: 'model_api', target_id: 'current' },
    },
    { submit: async (body) => body },
  )
  assert.equal(next.client_request_id, 'first-click')
  assert.equal(next.expected_route.target_id, 'current')
})
