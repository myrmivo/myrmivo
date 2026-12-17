import assert from 'node:assert/strict'
import { test } from 'node:test'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pullApp, retryImage } from '../src/cli/setup/pull.ts'

const image = 'ghcr.io/myrmivo/myrmivo:0.0.2@sha256:' + 'a'.repeat(64)
const manifest = 'services:\n  app:\n    image: ' + image + '\n'
const args = ['compose', 'pull', 'app']

test('only retry registry auth failures on the digest-pinned Myrmivo app', () => {
  for (const msg of ['denied: denied', 'Unauthorized', 'pull access denied'])
    assert.equal(retryImage(manifest, msg), image)
  for (const msg of ['timeout', 'permission denied on docker.sock', 'manifest unknown', '429'])
    assert.equal(retryImage(manifest, msg), undefined)
  for (const invalid of [
    manifest.replace('app:', 'db:'),
    manifest.replace('ghcr.io', 'other.io'),
    manifest.replace('myrmivo/myrmivo', 'myrmivo/other'),
    manifest.split('@')[0],
    manifest.trim() + 'a',
  ])
    assert.equal(retryImage(invalid, 'denied'), undefined)
})

test('temporary pull configuration is scoped and cleaned on success and failure', (t) => {
  const cwd = mkdtempSync(join(tmpdir(), 'myrmivo-test-'))
  t.after(() => rmSync(cwd, { recursive: true, force: true }))
  writeFileSync(join(cwd, 'config.json'), '{"credsStore":"test"}')
  writeFileSync(
    join(cwd, 'docker'),
    `#!/bin/sh
echo "$*" >> calls
case "$1" in
  compose) echo "$RESULT" >&2; test "$RESULT" = ok ;;
  context) echo isolated ;;
  pull) echo "$DOCKER_CONFIG" > dir
        cat "$DOCKER_CONFIG/config.json" > isolated
        test -z "$DOCKER_AUTH_CONFIG" && test "$FAIL" != yes ;;
esac
`,
    { mode: 0o700 },
  )
  const run = (RESULT, FAIL) =>
    pullApp(
      cwd,
      {
        PATH: cwd + ':/usr/bin:/bin',
        DOCKER_CONFIG: cwd,
        DOCKER_AUTH_CONFIG: 'test',
        RESULT,
        FAIL,
      },
      args,
      manifest,
    )
  const read = (name) => readFileSync(join(cwd, name), 'utf8').trim()
  run('ok')
  assert.throws(() => run('timeout'), /Compose failed/)
  assert.equal(read('calls'), 'compose pull app\ncompose pull app')
  run('denied')
  assert.equal(existsSync(read('dir')), false)
  assert.deepEqual(JSON.parse(read('isolated')), {
    currentContext: 'isolated',
    auths: { 'ghcr.io': {} },
  })
  assert.throws(() => run('unauthorized', 'yes'), /Anonymous Myrmivo image pull failed/)
  assert.equal(existsSync(read('dir')), false)
  assert.equal(read('config.json'), '{"credsStore":"test"}')
  assert.deepEqual(
    read('calls').split('\n').slice(2),
    Array(2)
      .fill(['compose pull app', 'context show', 'pull ' + image])
      .flat(),
  )
})
