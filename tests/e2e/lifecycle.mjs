import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdtempSync } from 'node:fs'
import assert from 'node:assert/strict'
const env = { ...process.env, MYRMIVO_HOME: mkdtempSync('/private/tmp/myrmivo-test-') }
const run = async (command) =>
  JSON.parse(
    (
      await promisify(execFile)(
        process.execPath,
        [process.argv[2] || 'client/dist/cli.mjs', command],
        { env },
      )
    ).stdout,
  )
try {
  const [a, b] = await Promise.all([run('start'), run('start')])
  assert.equal(a.pid, b.pid)
  assert.equal(a.pid, (await run('status')).pid)
  assert.equal(a.backend, 'connected')
  assert.equal((await run('stop')).state, 'stopped')
  assert.notEqual((await run('start')).pid, a.pid)
  console.log('Concurrent start, status and restart passed')
} finally {
  await run('stop')
}
