import { execFileSync } from 'node:child_process'
import { mkdtempSync, readFileSync } from 'node:fs'
import { parseEnv } from 'node:util'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'
const home = mkdtempSync('/private/tmp/myr-compose-')
const env = {
  ...process.env,
  MYRMIVO_HOME: home,
  MYRMIVO_TEST_COMPOSE: '1',
  MYRMIVO_NO_BROWSER: '1',
  MYRMIVO_TEST_SKILL: process.cwd() + '/skills/myrmivo',
}
execFileSync('tar', ['xf', process.argv[2], '-C', home])
const run = (...args) =>
  JSON.parse(
    execFileSync(process.execPath, [home + '/package/dist/cli.mjs', ...args], {
      env,
      encoding: 'utf8',
    }),
  )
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
  assert.equal(run().state, 'ready')
  await call('message.send', { message_id: id, body: 'Synthetic history marker' })
  run('stop')
  run()
  run('uninstall')
  run('uninstall')
  assert.equal(run().state, 'ready')
  assert.equal((await call('sync', {})).messages[0].id, id)
  console.log('Compose package start, stop, uninstall twice and reinstall with history passed')
} finally {
  run('uninstall')
}
