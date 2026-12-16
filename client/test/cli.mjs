import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
test('CLI version and help', () => {
  const run = (arg) =>
    execFileSync(process.execPath, ['client/dist/cli.mjs', arg], { encoding: 'utf8' }).trim()
  assert.equal(run('--version'), '0.1.0')
  assert.match(run('--help'), /Usage:/)
})
