import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readEvents } from '../src/agent/client.ts'

function stream(raw, size = 8) {
  const b = new TextEncoder().encode(raw)
  return new ReadableStream({
    start(controller) {
      for (let start = 0; start < b.length; start += size) controller.enqueue(b.subarray(start, start + size))
      controller.close()
    },
  })
}

test('SSE parser preserves split UTF-8, ignores unknown events and stops at the first done', async () => {
  const packets = [
    ': keepalive',
    'event: ignored\ndata: invalid',
    'event: status\ndata: {"phase":"read","label":"读取文档"}',
    'event: delta\ndata: {"text":"画布 🎨"}',
    'event: done\ndata: {"message_id":"msg1"}',
    'event: delta\ndata: {"text":"extra"}',
    '',
  ].join('\n\n')
  for (const raw of [packets, packets.replaceAll('\n', '\r\n')]) {
    for (const size of [1, 5, 256]) {
      const results = []
      await readEvents(stream(raw, size), (e) => results.push(e))
      assert.deepEqual(
        results.map((e) => e.event),
        ['status', 'delta', 'done'],
      )
      assert.equal(results[1].data.text, '画布 🎨')
    }
  }
})
test('An incomplete answer is never reported as done', async () => {
  await assert.rejects(
    readEvents(stream('event: delta\ndata: {"text":"incomplete"}\n\n'), () => {}),
    { code: 'INCOMPLETE_STREAM' },
  )
  await assert.rejects(
    readEvents(stream('event: error\ndata: {"code":"DIFY_LIMIT","message":"稍后再试"}\n\n'), () => {}),
    { code: 'DIFY_LIMIT' },
  )
})
