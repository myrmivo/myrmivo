import { endpoint } from '../src/connector/mcp/server.ts'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import test from 'node:test'
import assert from 'node:assert/strict'
test('loopback MCP defers send until correlated synthetic App Server event', async (t) => {
  const secret = randomUUID()
  const commands = []
  const { server, complete } = endpoint(
    secret,
    (id) => (id === 'a' ? 'binding' : undefined),
    async (...args) => commands.push(args),
  )
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const params = {
    name: 'send',
    arguments: { body: '@agent question' },
    _meta: {
      threadId: 'a',
      callId: '1',
      'x-codex-turn-metadata': { thread_id: 'a', turn_id: 't' },
    },
  }
  const call = async (auth, p) =>
    fetch('http://127.0.0.1:' + server.address().port + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + auth },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: p }),
    })
  assert.equal((await call('invalid', params)).status, 403)
  assert.ok(
    (
      await (
        await call(secret, { ...params, arguments: { ...params.arguments, threadId: 'b' } })
      ).json()
    ).error,
  )
  const { result } = await (await call(secret, params)).json()
  assert.equal(commands.length, 0)
  const event = {
    threadId: 'a',
    turnId: 't',
    item: {
      type: 'mcpToolCall',
      status: 'completed',
      server: 'myrmivo',
      tool: 'send',
      arguments: params.arguments,
      id: '1',
      result,
    },
  }
  assert.ok(await complete(event))
  assert.equal(await complete(event), false)
  assert.deepEqual(commands, [
    [
      'message.send',
      'binding',
      { body: '@agent question', message_id: JSON.parse(result.content[1].text).message_id },
    ],
  ])
})
