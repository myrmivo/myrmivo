import { execFileSync } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import assert from 'node:assert/strict'
const home = mkdtempSync('/private/tmp/myr-claude-')
const env = {
  HOME: home,
  PATH: process.env.PATH,
  CLAUDE_CONFIG_DIR: home + '/claude',
  MYRMIVO_HOME: home,
}
const run = (command, ...args) =>
  JSON.parse(
    execFileSync(process.execPath, ['client/dist/cli.mjs', command, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env:
        command === 'start'
          ? {
              ...env,
              MYRMIVO_TEST_CLAUDE: '1',
              MYRMIVO_CONNECTOR_TOKEN: process.env.MYRMIVO_CONNECTOR_TOKEN,
            }
          : env,
    }),
  )
assert.equal(run('start').state, 'ready')
try {
  assert.equal(run('status').claude.loaded, 0)
  for (const args of [['whoami'], ['list'], ['send', '@example hello'], ['status', 'message']]) {
    assert.throws(
      () => run(...args),
      (err) => err.stderr.includes('unverified'),
    )
  }
  console.log('Unregistered process denied for all four Claude CLI commands')
} finally {
  run('stop')
}
