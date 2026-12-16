import { execFileSync } from 'node:child_process'
import { mkdtempSync, existsSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import assert from 'node:assert/strict'
const home = mkdtempSync('/private/tmp/myr-')
const env = {
  ...process.env,
  MYRMIVO_HOME: home,
  MYRMIVO_TEST_SKILL: process.cwd() + '/skills/myrmivo',
}
const run = (file, ...args) =>
  JSON.parse(execFileSync(process.execPath, [file, ...args], { env, encoding: 'utf8' }))
const entry = join(home, 'bin/myrmivo')
const dir = join(home, 'package')
execFileSync('tar', ['xf', process.argv[2], '-C', home])
const source = join(dir, 'dist/cli.mjs')
const initial = run(source)
assert.equal(initial.state, 'ready')
assert.ok(existsSync(join(home, 'claude/skills/myrmivo/SKILL.md')))
renameSync(dir, dir + '-removed')
try {
  assert.equal(run(entry, 'status').pid, initial.pid)
  assert.equal(run(entry, 'stop').state, 'stopped')
  assert.equal(run(entry, 'start').state, 'ready')
  assert.equal(run(entry, 'uninstall').state, 'detached')
} finally {
  renameSync(dir + '-removed', dir)
}
assert.equal(run(source, 'uninstall').state, 'detached')
assert.ok(!existsSync(join(home, 'claude/skills/myrmivo/SKILL.md')))
assert.ok(existsSync(join(home, 'data/journal.db')))
assert.equal(run(source).state, 'ready')
assert.equal(run(entry, 'uninstall').state, 'detached')
console.log('Independent installed files, repeated uninstall and reinstall passed')
