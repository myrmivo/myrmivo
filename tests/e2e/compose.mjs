import { bundled } from '../../client/src/cli/setup/images.ts'
import { archiveScenario } from './archives.mjs'
import { scenarios } from './scenarios.mjs'
import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const home = mkdtempSync(
  (process.platform === 'darwin' ? '/private/tmp' : '/tmp') + '/myr-compose-',
)
const release = process.argv.includes('--release')
const env = { ...process.env, MYRMIVO_HOME: home, MYRMIVO_NO_BROWSER: '1' }
if (release) {
  for (const key of Object.keys(env)) {
    if (key.startsWith('MYRMIVO_TEST_') && key !== 'MYRMIVO_TEST_MCP_PORT') delete env[key]
  }
} else {
  env.MYRMIVO_TEST_COMPOSE = '1'
  env.MYRMIVO_TEST_SKILL = process.cwd() + '/skills/myrmivo'
}
execFileSync('tar', ['xf', process.argv[2], '-C', home])
if (release) {
  const pkg = JSON.parse(readFileSync(home + '/package/package.json', 'utf8'))
  assert.match(pkg.myrmivo.ref, /^[0-9a-f]{40}$/)
  bundled(readFileSync(home + '/package/compose.yaml', 'utf8'))
  env.MYRMIVO_IMAGES = 'bundled'
}
// Allow the HTTP pool to observe closed connections while Compose restarts.
const exec = promisify(execFile)
async function run(...args) {
  const { stdout } = await exec(process.execPath, [home + '/package/dist/cli.mjs', ...args], {
    env,
    encoding: 'utf8',
  })
  return JSON.parse(stdout)
}
const id = randomUUID()
const origin = 'http://127.0.0.1:17891'
async function call(type, payload) {
  const token = parseEnv(readFileSync(home + '/.env', 'utf8')).MYRMIVO_OWNER_TOKEN
  const r = await fetch(origin + '/api/v1', {
    method: 'POST',
    headers: {
      Origin: origin,
      Authorization: 'Bearer ' + token,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ v: 1, type, request_id: randomUUID(), payload }),
  })
  assert.ok(r.ok)
  return (await r.json()).payload
}
try {
  assert.equal((await run()).state, 'ready')
  const html = await fetch(origin)
  assert.equal(html.status, 200)
  assert.match(await html.text(), /<script[^>]+src=/)
  for (const path of ['.agents', 'claude']) {
    assert.match(
      readFileSync(home + '/' + path + '/skills/myrmivo/SKILL.md', 'utf8'),
      /name: myrmivo/,
    )
  }
  await call('message.send', { message_id: id, body: 'Synthetic history marker' })
  const token = parseEnv(readFileSync(home + '/.env', 'utf8')).MYRMIVO_CONNECTOR_TOKEN
  await scenarios(call, token)
  await archiveScenario(token)
  await run('stop')
  await run()
  await run('uninstall')
  await run('uninstall')
  assert.equal((await run()).state, 'ready')
  assert.equal((await call('sync', {})).messages[0].id, id)
  console.log('Compose package start, stop, uninstall twice and reinstall with history passed')
} finally {
  await run('uninstall')
}
