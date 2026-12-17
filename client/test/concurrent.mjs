import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { WebSocketServer } from 'ws'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdirSync, mkdtempSync, rmSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from '../src/connector/journal/index.ts'

test('Codex connector isolates failures, busy sessions and parallel receipts', async (t) => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'myr-'))
  mkdirSync(join(home, 'run'))
  const server = createServer()
  const wss = new WebSocketServer({ server })
  const db = new Journal(':memory:')
  let adapter
  t.after(async () => {
    await adapter?.stop()
    wss.close()
    server.close()
    db.close()
    rmSync(home, { recursive: true })
  })
  server.listen(join(home, 'run/codex.sock'))
  await once(server, 'listening')
  const starts = new Map(),
    acks = [],
    sync = []
  const ids = ['broken', 'busy', 'queued', 'a', 'b', 'wrong-target']
  wss.on('connection', (ws) =>
    ws.on('message', (raw) => {
      const { id, method, params } = JSON.parse(raw)
      if (!id) return
      const tid = params.threadId
      const thread = { id: tid, status: { type: tid === 'busy' ? 'active' : 'idle' } }
      const result =
        {
          'thread/loaded/list': { data: ids, nextCursor: null },
          'thread/read': { thread },
          'thread/resume': { thread },
          'thread/queue/list': { data: tid === 'queued' ? [{}] : [] },
          'turn/start': { turn: { id: 'turn-' + tid, status: 'inProgress' } },
        }[method] ?? {}
      ws.send(JSON.stringify({ id, result }))
      if (method !== 'turn/start') return
      assert.equal(starts.has(tid), false)
      starts.set(tid, params.input)
      if (starts.size === 2) {
        const emit = (threadId, source) =>
          ws.send(
            JSON.stringify({
              method: 'item/completed',
              params: { threadId, item: { type: 'userMessage', content: starts.get(source) } },
            }),
          )
        emit('a', 'b')
        emit('b', 'b')
        setTimeout(() => emit('a', 'a'), 100)
      }
    }),
  )
  t.mock.method(globalThis, 'fetch', async (_, init) => {
    const { type, request_id, payload: p } = JSON.parse(init.body)
    const tid = p.binding_id
    if (tid === 'broken') return new Response(null, { status: 503 })
    let payload = null
    if (type === 'sync') {
      sync.push(tid)
      payload = {
        binding_id: tid === 'wrong-target' ? 'a' : tid,
        delivery_id: 'd-' + tid,
        message_id: 'm-' + tid,
        attempt: 1,
        body: 'for-' + tid,
        expires_at: new Date(Date.now() + 60000).toISOString(),
      }
    }
    if (type === 'delivery.status') acks.push([tid, p.delivery_id, p.state])
    return Response.json({ v: 1, request_id, payload })
  })
  const outfile = join(home, 'adapter.mjs')
  await build({
    entryPoints: ['client/src/connector/adapters/codex/cli.ts'],
    outfile,
    bundle: true,
    platform: 'node',
    format: 'esm',
    banner: {
      js: "import {createRequire} from 'node:module'; const require=createRequire(import.meta.url)",
    },
  })
  const { testCLI } = await import(outfile)
  process.env.MYRMIVO_TEST_MCP_PORT = '0'
  delete process.env.MYRMIVO_TEST_CODEX_DAEMON
  adapter = await testCLI(home, db, crypto.randomUUID())
  for (let i = 0; i < 80 && acks.length < 2; i++) await delay(50)
  assert.deepEqual(sync.sort(), ['a', 'b', 'wrong-target'])
  assert.deepEqual(acks, [
    ['b', 'd-b', 'delivered'],
    ['a', 'd-a', 'delivered'],
  ])
  assert.ok(adapter.status().sessionErrors)
  for (const tid of ['a', 'b']) assert.ok(starts.get(tid)[0].text.endsWith('for-' + tid))
})
