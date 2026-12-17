// macOS only. Real bundled app-server + queue, simulated window parent,
// loopback model and backend. Never use an existing profile or desktop session.
import { build } from 'esbuild'
import { execFileSync, spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { mkdirSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { Journal } from '../../client/src/connector/journal/index.ts'
import { desktopBinary } from '../../client/src/ipc/desktop.ts'
import { endpoint } from '../../client/src/connector/mcp/server.ts'
import { mcpConfig, setPermissions } from '../../client/src/ipc/config.ts'

const home = mkdtempSync('/private/tmp/myr-desktop-'),
  profile = home + '/profile'
mkdirSync(profile, { mode: 0o700 })
const outfile = home + '/adapter.mjs'
await build({
  entryPoints: ['client/src/connector/adapters/codex/desktop.ts'],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
})
const { desktop, discover: scan, snapshot, empty, enqueue } = await import(outfile)
const journal = new Journal(':memory:')
const token = crypto.randomUUID()
let app,
  child,
  target,
  invoked = false
let named = false
const identities = []
const sent = [],
  acks = []
async function api(type, id, p) {
  if (type === 'list') return [{ self: true, name: 'codex-' + id }]
  if (type === 'session.identity') identities.push([id, p.slug])
  if (type === 'message.send') sent.push([id, p.body])
  if (type === 'delivery.status') acks.push([id, p.state])
  if (type === 'sync' && id === target)
    return {
      binding_id: id,
      message_id: 'msg',
      delivery_id: 'delivery',
      attempt: 1,
      body: 'WAKE_TEST',
      expires_at: new Date(Date.now() + 60000).toISOString(),
    }
}
const mcp = endpoint(token, (id) => (app?.has(id) ? id : undefined), api)
const model = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const identify = body.includes('WAKE_TEST') && !named
  if (identify) named = true
  const call = !identify && body.includes('WAKE_TEST') && !invoked
  if (call) invoked = true
  const item = identify
    ? {
        type: 'function_call',
        namespace: 'mcp__myrmivo',
        name: 'set_identity',
        arguments: JSON.stringify({ slug: 'web-ui' }),
        call_id: 'call_identity',
        id: 'fc_identity',
      }
    : call
      ? {
          type: 'function_call',
          namespace: 'mcp__myrmivo',
          name: 'send',
          arguments: JSON.stringify({ body: '@peer received' }),
          call_id: 'call_1',
          id: 'fc_1',
        }
      : {
          type: 'message',
          role: 'assistant',
          id: 'msg_1',
          content: [{ type: 'output_text', text: 'OK' }],
        }
  res.writeHead(200, { 'Content-Type': 'text/event-stream' })
  for (const event of [
    { type: 'response.created', response: { id: 'resp_1' } },
    { type: 'response.output_item.done', item, output_index: 0 },
    { type: 'response.completed', response: { id: 'resp_1', status: 'completed', output: [item] } },
  ])
    res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n')
  res.end()
})
for (const server of [model, mcp.server]) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
}
const config = mcpConfig(token, mcp.server.address().port)
writeFileSync(
  profile + '/config.toml',
  setPermissions(config, config, true) +
    '\n[mcp_servers.myrmivo.tools.set_identity]\napproval_mode = "approve"\n',
)
const env = {
  HOME: home,
  PATH: '/usr/bin:/bin',
  CODEX_HOME: profile,
  CODEX_SQLITE_HOME: profile,
  LANG: 'en_US.UTF-8',
}
try {
  child = spawn(
    desktopBinary,
    [
      '--no-daemon',
      'app-server',
      '-c',
      'model_provider="fixture"',
      '-c',
      'model_providers.fixture={name="fixture",base_url="http://127.0.0.1:' +
        model.address().port +
        '/v1",wire_api="responses"}',
    ],
    { env, cwd: home, stdio: ['pipe', 'pipe', 'ignore'] },
  )
  const send = (x) => child.stdin.write(JSON.stringify(x) + '\n')
  const pending = new Map(),
    done = new Set()
  createInterface({ input: child.stdout }).on('line', (line) => {
    const msg = JSON.parse(line)
    if (msg.method === 'turn/completed') done.add(msg.params.threadId)
    if (msg.method && msg.id != null) send({ id: msg.id, result: { decision: 'decline' } })
    else if (!msg.method) pending.get(msg.id)?.(msg)
  })
  const rpc = (method, params) =>
    new Promise((resolve, reject) => {
      const id = crypto.randomUUID()
      const timer = setTimeout(() => reject(Error(method)), 10000)
      pending.set(id, (m) => {
        clearTimeout(timer)
        pending.delete(id)
        if (m.error) reject(Error(method))
        else resolve(m.result)
      })
      send({ id, method, params })
    })
  const until = async (fn) => {
    for (let i = 0; i < 200; i++) {
      if (fn()) return
      await delay(100)
    }
    throw Error(String(fn))
  }
  await rpc('initialize', {
    clientInfo: { name: 'myrmivo_test', title: 'Test', version: '1' },
    capabilities: { experimentalApi: true },
  })
  send({ method: 'initialized' })
  async function chat() {
    const { thread } = await rpc('thread/start', {
      cwd: home,
      model: 'gpt-5.4',
      sandbox: 'workspace-write',
      ephemeral: false,
    })
    await rpc('turn/start', { threadId: thread.id, input: [{ type: 'text', text: 'ready' }] })
    await until(() => done.has(thread.id))
    return thread.id
  }
  const a = await chat()
  // Inspect only the isolated child. Simulate the GUI parent identity in
  // both process listings, never inspect actual windows or their logs.
  const inspect = async (path, args) => {
    const pid = String(child.pid)
    const parent = '/Applications/ChatGPT.app/Contents/MacOS/ChatGPT'
    const read = (args) =>
      execFileSync(path, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    if (path === '/bin/ps' && args.includes('-U')) {
      const row = read(['-p', pid, '-ww', '-o', args.at(-1)])
      return { stdout: row + process.getuid() + ' ' + process.pid + ' 1 ' + parent + '\n' }
    }
    if (path === '/bin/ps') {
      assert.ok(args.includes(pid))
      return { stdout: read(args) }
    }
    assert.equal(path, '/usr/sbin/lsof')
    assert.ok(args.includes(pid + ',' + process.pid))
    return {
      stdout:
        read(args.map((x) => (x === pid + ',' + process.pid ? pid : x))) +
        'p' +
        process.pid +
        '\nftxt\nn' +
        parent +
        '\n',
    }
  }
  const discover = async () =>
    child.signalCode || child.exitCode !== null ? [] : scan(profile, inspect)
  assert.equal((await discover()).length, 1)
  const io = {
    discover,
    snapshot,
    empty,
    enqueue: (p, id, text) => {
      return enqueue(p, id, text, home)
    },
  }
  const probe = async (threadId, name) => {
    const params = {
      name,
      arguments: {},
      _meta: {
        threadId,
        callId: 'probe',
        'x-codex-turn-metadata': { thread_id: threadId, turn_id: 't' },
      },
    }
    const res = await fetch('http://127.0.0.1:' + mcp.server.address().port + '/mcp', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    })
    return (await res.json()).result
  }
  app = desktop(profile, false, journal, api, mcp.complete, () => false, io)
  await until(() => app.has(a))
  assert.equal(JSON.parse((await probe(a, 'whoami')).content[0].text).name, 'codex-' + a)
  assert.equal(JSON.parse((await probe(a, 'list')).content[0].text)[0].self, true)
  const b = await chat()
  await until(() => app.has(a) && app.has(b))
  target = a
  await until(() => sent.length > 0)
  await delay(2000)
  assert.deepEqual(identities, [[a, 'web-ui']])
  assert.deepEqual(sent, [[a, '@peer received']])
  assert.deepEqual(acks, [
    [a, 'queued'],
    [a, 'delivered'],
  ])
  for (const [threadId, n] of [
    [a, 2],
    [b, 1],
  ]) {
    const { thread } = await rpc('thread/read', { threadId, includeTurns: true })
    assert.equal(thread.turns.length, n)
  }
  child.kill()
  await once(child, 'exit')
  await until(() => !app.has(a) && !app.has(b))
  assert.equal((await probe(a, 'list')).isError, true)
  assert.equal(app.status().errors, 0)
  console.log(
    'Bundled Codex: two live threads, one queued turn, one verified MCP reply, no duplicate',
  )
} finally {
  console.log(app?.status(), { invoked, acks: acks.map((a) => a[1]) })
  await app?.stop()
  if (child?.exitCode === null && !child.signalCode) {
    child.kill()
    await once(child, 'exit')
  }
  journal.close()
  for (const server of [model, mcp.server]) {
    server.close()
    server.closeAllConnections()
  }
  rmSync(home, { recursive: true, force: true })
}
