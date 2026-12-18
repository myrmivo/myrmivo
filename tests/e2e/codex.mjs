import WebSocket from 'ws'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { once } from 'node:events'
const home = mkdtempSync('/private/tmp/myr-codex-')
const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: home + '/codex' }
const shared = process.argv.includes('--daemon')
const socket =
  home + (shared ? '/codex/app-server-control/app-server-control.sock' : '/run/codex.sock')
const daemon = (command) =>
  execFileSync('codex', ['app-server', 'daemon', command], { cwd: home, env, encoding: 'utf8' })
const run = (command) =>
  JSON.parse(
    execFileSync(process.execPath, ['client/dist/cli.mjs', ...(command ? [command] : [])], {
      encoding: 'utf8',
      env: {
        ...env,
        MYRMIVO_HOME: home,
        MYRMIVO_TEST_CODEX: '1',
        MYRMIVO_TEST_MCP_PORT: process.env.MYRMIVO_TEST_MCP_PORT,
        MYRMIVO_TEST_CODEX_DAEMON: shared ? '1' : '0',
        MYRMIVO_TEST_SKILL: process.cwd() + '/skills/myrmivo',
        MYRMIVO_CONNECTOR_TOKEN: process.env.MYRMIVO_CONNECTOR_TOKEN,
      },
    }),
  )
assert.equal(run().state, 'ready')
const app = shared
  ? null
  : spawn(
      'codex',
      ['--no-daemon', 'app-server', '--listen', 'unix://' + home + '/run/codex.sock'],
      { cwd: home, env, stdio: 'ignore' },
    )
let started = false
try {
  if (shared) {
    assert.throws(
      () => daemon('version'),
      (error) => error.stderr.includes(socket) && error.stderr.includes('No such file'),
    )
    daemon('start')
    started = true
    console.log(daemon('version'))
  }
  for (let i = 0; i < 30; i++) {
    await delay(500)
    const status = run('status')
    if (status.codex.connected) {
      assert.equal(status.codex.loaded, 0)
      console.log('Isolated Codex App Server connected, no loaded sessions')
      break
    }
    if (i === 29) throw Error('App server unavailable')
  }
  const peer = new WebSocket('ws+unix://' + socket + ':/')
  await once(peer, 'open')
  let seq = 0
  async function rpc(method, params) {
    const id = ++seq
    peer.send(JSON.stringify({ id, method, params }))
    while (true) {
      const [buf] = await once(peer, 'message', { signal: AbortSignal.timeout(5000) })
      const data = JSON.parse(buf.toString())
      if (data.id === id) {
        if (data.error) throw Error(data.error.message)
        return data.result
      }
    }
  }
  try {
    await rpc('initialize', {
      clientInfo: { name: 'myrmivo_test', title: 'Test', version: '1' },
      capabilities: { experimentalApi: true },
    })
    peer.send(JSON.stringify({ method: 'initialized' }))
    const skills = await rpc('skills/list', { cwds: [home], forceReload: true })
    assert.ok(skills.data.some((group) => group.skills.some((skill) => skill.name === 'myrmivo')))
    console.log('Isolated Codex App Server found the installed Skill')
    const tools = await rpc('mcpServerStatus/list', {})
    const entry = tools.data.find((x) => x.name === 'myrmivo')
    assert.ok(entry)
    assert.deepEqual(Object.keys(entry.tools).sort(), [
      'list',
      'send',
      'set_identity',
      'status',
      'whoami',
    ])
    await rpc('thread/start', { cwd: home, ephemeral: true, sandbox: 'workspace-write' })
    const { thread } = await rpc('thread/start', {
      cwd: home,
      ephemeral: false,
      sandbox: 'workspace-write',
    })
    for (let i = 0; i < 15 && !run('status').codex.waitingForFirstMessage; i++) await delay(400)
    assert.equal(run('status').codex.waitingForFirstMessage, 1)
    assert.equal(run('status').codex.loaded, 0)
    await rpc('thread/inject_items', {
      threadId: thread.id,
      items: [
        {
          type: 'message',
          role: 'user',
          content: [{ type: 'input_text', text: 'Synthetic registration fixture' }],
        },
      ],
    })
    for (let i = 0; i < 15 && run('status').codex.loaded === 0; i++) await delay(400)
    assert.equal(run('status').codex.loaded, 1)
    assert.equal(run('status').codex.waitingForFirstMessage, 0)
    console.log('Registered one test thread with synthetic history', thread.status.type)
  } finally {
    peer.terminate()
  }
} finally {
  if (started) daemon('stop')
  if (app && app.exitCode === null) {
    const exited = once(app, 'exit')
    app.kill('SIGTERM')
    await exited
  }
  run('uninstall')
}
