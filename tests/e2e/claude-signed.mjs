// macOS only. Pass the Desktop Claude Code executable and an older signed CLI.
// Synthetic session records and backend. No model or user profile is required.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { existsSync, readFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { build } from 'esbuild'

const binaries = process.argv.slice(2)
assert.equal(binaries.length, 2)
const home = mkdtempSync('/private/tmp/myr-signed-')
const profile = join(home, 'claude')
const sessions = join(profile, 'sessions')
const children = []
const live = new Map()
const requests = []
const token = randomUUID()
const outfile = join(home, 'adapter.mjs')
let adapter
const server = createServer(async (req, res) => {
  let raw = ''
  for await (const chunk of req) raw += chunk
  try {
    const data = JSON.parse(raw)
    const result = await adapter.command(req.socket, data)
    res.end(JSON.stringify(result))
  } catch {
    res.writeHead(403).end()
  }
})
async function waitFor(fn) {
  for (let i = 0; i < 200; i++) {
    if (fn()) return
    await delay(100)
  }
  assert.fail('Unexpected registrations: ' + JSON.stringify([...live.values()]))
}
try {
  mkdirSync(sessions, { recursive: true })
  mkdirSync(join(home, 'run'))
  server.listen(join(home, 'run/connector.sock'))
  await once(server, 'listening')
  const cli = join(home, 'cli.mjs')
  writeFileSync(
    cli,
    "import {agent} from './agent.mjs';console.log(JSON.stringify(await agent(process.argv[2])))",
  )
  await build({
    entryPoints: ['client/src/ipc/client.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile: join(home, 'agent.mjs'),
  })
  writeFileSync(
    join(home, 'profiles.json'),
    JSON.stringify({ claude: profile, shareLabels: false }),
  )
  await build({
    entryPoints: ['client/src/connector/adapters/claude-code/index.ts'],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile,
  })
  mkdirSync(join(home, 'native'))
  const { copyFileSync } = await import('node:fs')
  copyFileSync('client/dist/native/image', join(home, 'native/image'))
  const { testClaude } = await import(outfile)
  globalThis.fetch = async (_, options) => {
    const { type, request_id, payload } = JSON.parse(options.body)
    requests.push(type)
    if (type === 'session.register') live.set(payload.binding_id, payload.description)
    if (type === 'session.unregister') live.delete(payload.binding_id)
    return Response.json({
      v: 1,
      type,
      request_id,
      payload: type === 'list' ? [{ self: true, name: payload.binding_id }] : null,
    })
  }
  function record(pid, sessionId) {
    writeFileSync(
      join(sessions, pid + '.json'),
      JSON.stringify({
        pid,
        sessionId,
        procStart: 1,
        peerProtocol: 1,
        status: 'busy',
        messagingSocketPath: join(home, 'unused'),
      }),
    )
  }
  const ids = [randomUUID(), randomUUID()]
  const temporary = join(home, 'updating-cli')
  copyFileSync(binaries[1], temporary)
  for (const [i, bin] of [binaries[0], temporary].entries()) {
    const hook = join(home, 'probe-' + i)
    writeFileSync(
      hook,
      [
        'set -e',
        'touch ' + home + '/' + i + '-started',
        'for i in $(seq 1 200); do [ -f ' + home + '/ready ] && break; sleep 0.1; done',
        'test -f ' + home + '/ready',
        ...['whoami', 'list'].map(
          (command) => `"${process.execPath}" ${cli} ${command} > ${home}/${i}-${command}`,
        ),
        'touch ' + home + '/' + i + '-done',
      ].join('\n'),
    )
    const settings = JSON.stringify({
      hooks: { SessionStart: [{ hooks: [{ type: 'command', command: '/bin/sh ' + hook }] }] },
    })
    const child = spawn(
      bin,
      [
        '--settings',
        settings,
        '-p',
        '--strict-mcp-config',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
        '--verbose',
      ],
      {
        cwd: home,
        stdio: ['pipe', 'ignore', 'ignore'],
        env: {
          HOME: home,
          MYRMIVO_HOME: home,
          CLAUDE_CONFIG_DIR: join(home, 'fixture-' + i),
          PATH: '/usr/bin:/bin',
          ANTHROPIC_BASE_URL: 'http://127.0.0.1:1',
          ANTHROPIC_API_KEY: 'fixture',
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
        },
      },
    )
    children.push(child)
    await once(child, 'spawn')
    record(child.pid, ids[i])
  }
  record(process.pid, randomUUID())
  writeFileSync(join(sessions, '999999.json'), '{bad')

  adapter = testClaude(home, { id: 'fixture' }, token)
  await waitFor(() => live.size === 2)
  assert.equal(live.get(ids[0]), 'Claude Desktop')
  assert.equal(live.get(ids[1]), 'Claude Code')
  assert.equal(adapter.status().loaded, 2)
  assert.equal(adapter.status().skipped.invalid_record, 1)
  assert.equal(adapter.status().skipped.unverified, 1)
  assert.match(adapter.status().hint, /Restart/)
  assert.ok(!JSON.stringify(adapter.status()).includes(home))
  // Force the next signature refresh after removing only our isolated copy.
  const { unlinkSync } = await import('node:fs')
  await waitFor(() => existsSync(join(home, '1-started')))
  unlinkSync(temporary)
  const clock = Date.now
  Date.now = () => clock() + 301000
  writeFileSync(join(home, 'ready'), '')
  for (const [i, id] of ids.entries()) {
    await waitFor(() => existsSync(join(home, i + '-done')))
    assert.equal(JSON.parse(readFileSync(join(home, i + '-whoami'), 'utf8')).name, id)
    assert.equal(JSON.parse(readFileSync(join(home, i + '-list'), 'utf8'))[0].name, id)
  }
  record(children[1].pid, ids[0])
  await waitFor(() => live.size === 0)
  assert.equal(adapter.status().skipped.duplicate, 2)
  record(children[1].pid, ids[1])
  await waitFor(() => live.size === 2)
  assert.equal(adapter.status().skipped.duplicate, 0)
  children[0].kill('SIGKILL')
  await waitFor(() => live.size === 1 && live.has(ids[1]))
  assert.equal(adapter.status().skipped.inactive, 1)
  await adapter.stop()
  adapter = testClaude(home, { id: 'cold' }, token)
  await waitFor(() => adapter.status().skipped.restart_required === 1)
  assert.equal(adapter.status().loaded, 0)
  assert.match(adapter.status().hint, /Restart/)
  assert.ok(requests.every((t) => t.startsWith('session.') || t === 'list'))
  console.log(
    'Signed Desktop + CLI registered. Untrusted PID, duplicate and closed session rejected.',
  )
} finally {
  server.close()
  await adapter?.stop()
  for (const c of children) if (c.exitCode === null && !c.signalCode) c.kill('SIGKILL')
  rmSync(home, { recursive: true, force: true })
}
