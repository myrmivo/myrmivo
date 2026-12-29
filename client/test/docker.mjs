import { spawnSync } from 'node:child_process'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkDocker, dockerError, readinessError } from '../src/cli/setup/docker.ts'

function fixture(t, script) {
  const path = mkdtempSync(join(tmpdir(), 'myrmivo-docker-'))
  const original = process.env
  process.env = { PATH: path }
  t.after(() => {
    process.env = original
    rmSync(path, { recursive: true, force: true })
  })
  if (script) writeFileSync(join(path, 'docker'), '#!/bin/sh\n' + script, { mode: 0o700 })
}

test('missing Docker executable', (t) => {
  fixture(t)
  assert.throws(checkDocker, /Docker CLI not found in PATH.*Install Docker/)
})

test('missing Compose plugin preserves stderr and suggests both Homebrew directories', (t) => {
  fixture(t, 'echo "docker: unknown command: docker compose" >&2; exit 17')
  assert.throws(checkDocker, (error) => {
    for (const text of [
      'Compose v2',
      'cliPluginsExtraDirs',
      '~/.docker/config.json',
      '/opt/homebrew/lib/docker/cli-plugins',
      '/usr/local/lib/docker/cli-plugins',
      'exit code 17',
      'docker: unknown command: docker compose',
    ])
      assert.ok(error.message.includes(text))
    return true
  })
})

test('daemon failure preserves diagnostics without credentials or chat URLs', (t) => {
  fixture(
    t,
    'if [ "$1" = info ]; then echo "Cannot connect $MYRMIVO_OWNER_TOKEN http://127.0.0.1:17891/#hidden Bearer private" >&2; exit 2; fi',
  )
  process.env.MYRMIVO_OWNER_TOKEN = 'secret-value'
  assert.throws(checkDocker, (error) => {
    assert.match(error.message, /Start Docker Desktop.*exit code 2.*\nCannot connect/)
    assert.doesNotMatch(error.message, /secret-value|http|hidden|private/)
    return true
  })
})

const all = 'db\nweb\napp\n'
test('stopped container takes precedence over port forwarding', async () => {
  assert.match((await readinessError('db\nweb')).message, /not running: app/)
})
test('unreachable port on Colima suggests a manual restart', async (t) => {
  fixture(t, 'test "$*" = "context show" && echo colima')
  assert.match((await readinessError(all, async () => false)).message, /17891.*colima restart/)
})
test('other contexts do not suggest Colima', async (t) => {
  fixture(t, 'echo desktop-linux')
  const error = await readinessError(all, async () => false)
  assert.match(error.message, /port forwarding/)
  assert.doesNotMatch(error.message, /colima/)
})
test('reachable port with failed HTTP checks', async () => {
  assert.match((await readinessError(all, async () => true)).message, /accepts connections/)
})

test('Docker errors redact overlapping secrets, credentials and token URLs', () => {
  const stderr = [
    'registry refused access',
    'prefix-private',
    '--token dummy',
    'Authorization: Basic dummy',
    'wss://example.test/#dummy',
    'https://example.test/?access_token=dummy',
    'Bearer dummy',
    'x' + 'a'.repeat(64) + '_suffix',
    'to\x1b[31mken=dummy',
  ].join('\n')
  const error = dockerError(
    'pull failed',
    { status: 1, stderr },
    {
      FIRST_TOKEN: 'prefix',
      SECOND_TOKEN: 'prefix-private',
    },
  )
  assert.match(error.message, /registry refused access/)
  assert.doesNotMatch(error.message, /dummy|private|example\.test|a{64}/)
})

test('failed compose up reports stopped services and keeps sanitized Docker diagnostics', (t) => {
  fixture(
    t,
    `case " $* " in
    *" up "*) echo "container exited $MYRMIVO_OWNER_TOKEN" >&2
              echo "http://127.0.0.1:17891/#$MYRMIVO_CONNECTOR_TOKEN" >&2
              exit 23 ;;
    *" ps --services --status running "*) echo "db web" ;;
    *" logs "*) echo "database migration failed version=8 SQLSTATE=42701 $MYRMIVO_DB_PASSWORD" ;;
  esac`,
  )
  const home = join(process.env.PATH, 'home')
  const result = spawnSync(process.execPath, ['client/dist/cli.mjs'], {
    env: {
      ...process.env,
      MYRMIVO_HOME: home,
      MYRMIVO_TEST_COMPOSE: '1',
      MYRMIVO_TEST_MCP_PORT: '0',
    },
    encoding: 'utf8',
  })
  assert.equal(result.status, 1)
  assert.match(result.stderr, /exit code 23/)
  assert.match(result.stderr, /container exited/)
  assert.match(result.stderr, /not running: app/)
  assert.match(result.stderr, /database migration failed version=8 SQLSTATE=42701/)
  assert.doesNotMatch(result.stdout + result.stderr, /127\.0\.0\.1|[a-f0-9]{64}/)
})

test('a legacy Compose wrapper can exit successfully without supporting v2', (t) => {
  fixture(t, 'echo "docker-compose version 1.29.2, build 5becea4c"')
  assert.throws(checkDocker, /v1 is unsupported.*Compose v2/)
})
