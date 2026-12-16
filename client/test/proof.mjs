import { Proofs } from '../src/connector/identity/codex.ts'
import { dispatch } from '../src/connector/delivery/dispatch.ts'
import { Journal } from '../src/connector/journal/index.ts'
import test from 'node:test'
import assert from 'node:assert/strict'

test('synthetic Codex event correlation, spoof, timeout and replay', () => {
  const proofs = new Proofs()
  const meta = {
    threadId: 'a',
    callId: '1',
    'x-codex-turn-metadata': { thread_id: 'a', turn_id: 't' },
  }
  const args = { threadId: 'b' }
  const begin = () => proofs.begin(meta, 'send', args, 0)
  const event = (text) => ({
    threadId: 'a',
    turnId: 't',
    item: {
      type: 'mcpToolCall',
      status: 'completed',
      server: 'myrmivo',
      tool: 'send',
      arguments: args,
      id: '1',
      result: { content: [{ type: 'text', text }] },
    },
  })
  const real = event(begin())
  assert.equal(proofs.consume(real, 10).thread, 'a')
  assert.equal(proofs.consume(real, 10), undefined)
  assert.equal(proofs.consume({ ...event(begin()), threadId: 'b' }, 10), undefined)
  assert.equal(proofs.consume(event(begin()), 30001), undefined)
  assert.throws(() => proofs.begin({ ...meta, threadId: 'b' }, 'send', args))
})
test('simulated busy, replacement, expired, unknown and lost acknowledgement', async () => {
  const j = new Journal(':memory:')
  const item = { binding: 'a', session: 'old', delivery: '1', expires: Date.now() + 5000 }
  let calls = 0
  const run = (patch) =>
    dispatch(
      j,
      item,
      () => ({ ...item, online: true, busy: false, ...patch }),
      async () => {
        calls++
        if (calls === 1) throw Error()
        return 'accepted'
      },
      async () => {
        throw Error('lost ack')
      },
    )
  for (const patch of [{ busy: true }, { session: 'new' }, { online: false }])
    assert.equal(await run(patch), 'deferred')
  const deadline = item.expires
  item.expires = 0
  assert.equal(await run(), 'deferred')
  item.expires = deadline
  assert.equal(await run(), 'uncertain')
  assert.equal(await run(), 'reconcile')
  item.delivery = '2'
  await assert.rejects(run(), /lost ack/)
  assert.equal(await run(), 'reconcile')
  assert.equal(calls, 2)
  assert.deepEqual(
    j
      .pending()
      .map((r) => r.state)
      .sort(),
    ['accepted', 'uncertain'],
  )
  j.close()
})
test('a later human-authorized attempt gets one handoff, the first stays blocked', async () => {
  const j = new Journal(':memory:')
  let calls = 0
  const run = (attempt) =>
    dispatch(
      j,
      { attempt, delivery: 'd', session: 's', binding: 'b', expires: Date.now() + 10000 },
      () => ({ binding: 'b', session: 's', busy: false, online: true }),
      async () => {
        calls++
        return 'uncertain'
      },
      async () => {},
    )
  assert.equal(await run(1), 'uncertain')
  assert.equal(await run(2), 'uncertain')
  assert.equal(await run(2), 'reconcile')
  assert.equal(await run(1), 'reconcile')
  assert.equal(calls, 2)
  j.close()
})
