import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { randomUUID, createHmac } from 'node:crypto'
import { createServer } from 'node:http'
import { checkMcpPort } from '../src/cli/setup/port.ts'
import { health } from '../src/connector/server/health.ts'
import { endpoint } from '../src/connector/mcp/server.ts'

test('a different installation cannot pass readiness or claim an occupied MCP port', async (t) => {
  const token = randomUUID()
  const server = createServer((req, res) => {
    assert.equal(req.headers.authorization, undefined)
    const nonce = req.headers['x-myrmivo-challenge']
    if (nonce)
      res.setHeader(
        'X-Myrmivo-Proof',
        createHmac('sha256', token)
          .update('myrmivo-ready:' + nonce)
          .digest('hex'),
      )
    res.writeHead(204).end()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const port = server.address().port
  const origin = 'http://127.0.0.1:' + port
  assert.equal(await health(token, origin), 'connected')
  assert.equal(await health(randomUUID(), origin), 'installation_mismatch')
  await assert.rejects(checkMcpPort(port), /other Myrmivo installation/)
  await new Promise((resolve) => server.close(resolve))
  await checkMcpPort(port)
})

test('verified reads distinguish backend refusal from missing binding and conflicting metadata', async (t) => {
  const secret = randomUUID()
  let allowed = false
  const mcp = endpoint(
    secret,
    (id) => (id === 'active' ? 'binding' : undefined),
    async (type, id) => {
      assert.equal(id, 'binding')
      assert.equal(type, 'list')
      if (!allowed) throw Error('Connector request rejected: 403')
      return [{ self: true, name: 'agent' }]
    },
  )
  mcp.server.listen(0, '127.0.0.1')
  await once(mcp.server, 'listening')
  t.after(() => mcp.server.close())
  async function call(name, threadId = 'active', thread_id = threadId) {
    const params = {
      name,
      arguments: {},
      _meta: {
        threadId,
        callId: 'exec-test',
        'x-codex-turn-metadata': { thread_id, turn_id: 't' },
      },
    }
    return (
      await fetch('http://127.0.0.1:' + mcp.server.address().port + '/mcp', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + secret },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
      })
    ).json()
  }
  for (const name of ['list', 'whoami'])
    assert.match((await call(name)).result.content[0].text, /403/)
  assert.equal((await call('whoami', 'active', 'other')).error.code, -32602)
  assert.equal((await call('list', 'closed')).result.isError, true)
  allowed = true
  assert.equal(JSON.parse((await call('whoami')).result.content[0].text).name, 'agent')
  assert.deepEqual(mcp.diagnostics(), {
    metadataRejected: 1,
    unbound: 1,
    backendRejected: 2,
    backendFailed: 0,
  })
})
