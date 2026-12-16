import WebSocket from 'ws'
import { execFileSync, spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { once } from 'node:events'
const home = mkdtempSync('/private/tmp/myr-codex-')
const env = { HOME: home, PATH: process.env.PATH, CODEX_HOME: home + '/codex' }
const run = (command) =>
  JSON.parse(
    execFileSync(process.execPath, ['client/dist/cli.mjs', ...(command ? [command] : [])], {
      encoding: 'utf8',
      env: {
        ...env,
        MYRMIVO_HOME: home,
        MYRMIVO_TEST_CODEX: '1',
        MYRMIVO_TEST_SKILL: process.cwd() + '/skills/myrmivo',
        MYRMIVO_CONNECTOR_TOKEN: process.env.MYRMIVO_CONNECTOR_TOKEN,
      },
    }),
  )
assert.equal(run().state, 'ready')
const app = spawn(
  'codex',
  ['--no-daemon', 'app-server', '--listen', 'unix://' + home + '/run/codex.sock'],
  { cwd: home, env, stdio: 'ignore' },
)
try {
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
  const peer = new WebSocket('ws+unix://' + home + '/run/codex.sock:/')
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
    console.log('MCP catalog', Object.keys(entry.tools))
    const { thread } = await rpc('thread/start', {
      cwd: home,
      ephemeral: true,
      sandbox: 'workspace-write',
    })
    for (let i = 0; i < 15 && run('status').codex.loaded === 0; i++) await delay(400)
    assert.equal(run('status').codex.loaded, 1)
    console.log('Registered one real empty thread', thread.status.type)
  } finally {
    peer.terminate()
  }
} finally {
  if (app.exitCode === null) {
    const exited = once(app, 'exit')
    app.kill('SIGTERM')
    await exited
  }
  run('uninstall')
}
