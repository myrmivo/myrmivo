import { canWake, startTurn } from '../src/connector/adapters/codex/wake.ts'
import test from 'node:test'
import assert from 'node:assert/strict'
test('wake only loaded idle session with empty queue', async () => {
  for (const [loaded, queue, status, id, expected] of [
    [[], [], 'idle', 'a', false],
    [['a'], [{}], 'idle', 'a', false],
    [['a'], [], 'active', 'a', false],
    [['a'], [], 'idle', 'b', false],
    [['a'], [], 'idle', 'a', true],
  ]) {
    const rpc = async (method) =>
      ({
        'thread/loaded/list': { data: loaded },
        'thread/queue/list': { data: queue },
        'thread/read': { thread: { id, status: { type: status } } },
      })[method]
    assert.equal(await canWake(rpc, 'a'), expected)
  }
})
test('direct turn preserves message identity and never falls back to queue on ambiguous failure', async () => {
  let count = 0
  const rpc = async (method, p) => {
    count++
    assert.equal(method, 'turn/start')
    assert.deepEqual(p, {
      threadId: 'a',
      clientUserMessageId: 'm',
      input: [{ type: 'text', text: 'hello', text_elements: [] }],
    })
    return {}
  }
  await assert.rejects(startTurn(rpc, 'a', 'm', 'hello'), /Unconfirmed/)
  assert.equal(count, 1)
})
