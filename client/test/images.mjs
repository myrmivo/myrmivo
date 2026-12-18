import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { bundled, image, resolveImages, select, storage } from '../src/cli/setup/images.ts'
import { retryImage } from '../src/cli/setup/pull.ts'
const hash = (a) => 'sha256:' + a.repeat(64)
const base = { app: hash('a'), web: hash('b') }
const current = { ...base, web: hash('c') }
const manifest =
  '  app:\n    image: ' +
  image('app', base.app) +
  '\n  web:\n    image: ' +
  image('web', base.web) +
  '\n'
test('separate pinned channels, including anonymous retries', () => {
  assert.deepEqual(bundled(manifest), base)
  assert.throws(() => bundled(manifest.replace('web-v1', 'web-v2')))
  assert.throws(() => image('app', base.app + '\n  injected: yes'))
  assert.equal(retryImage(manifest, 'denied', 'web'), image('web', base.web))
  assert.equal(retryImage(manifest, 'denied', 'app'), image('app', base.app))
  assert.equal(retryImage(manifest.replace('web-v1', 'app-v1'), 'denied', 'web'), undefined)
})
test('registry verifies the index bytes and both platforms', async () => {
  function mock(arches, corrupt = false) {
    return async (url, options) => {
      assert.equal(options.redirect, 'error')
      if (url.startsWith('https://ghcr.io/token?')) return Response.json({ token: 'test' })
      assert.match(url, /^https:\/\/ghcr.io\/v2\/myrmivo\/myrmivo\/manifests\/(app|web)-v1$/)
      assert.equal(options.headers.Authorization, 'Bearer test')
      const body = JSON.stringify({
        manifests: arches.map((architecture) => ({
          platform: { os: 'linux', architecture },
          digest: url.endsWith('web-v1') ? base.web : base.app,
        })),
      })
      return new Response(body, {
        headers: {
          'docker-content-digest': corrupt
            ? base.web
            : 'sha256:' + createHash('sha256').update(body).digest('hex'),
        },
      })
    }
  }
  const both = ['arm64', 'amd64']
  const pair = await resolveImages(mock(both))
  assert.notEqual(pair.app, pair.web)
  await assert.rejects(resolveImages(mock(both, true)), /digest mismatch/)
  await assert.rejects(resolveImages(mock(['amd64'])), /Incomplete/)
})
test('local history, unavailable channel and explicit rollback', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'myr-pins-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const disk = storage(home)
  const failed = async () => {
    throw Error('offline')
  }
  assert.deepEqual(await select(disk.read(), base, 'auto', failed), base)
  disk.save({ current, previous: base })
  assert.deepEqual(await select(disk.read(), base, 'auto', failed), current)
  assert.deepEqual(await select(disk.read(), base, 'rollback'), base)
  disk.save({ current: base, rejected: current })
  assert.deepEqual(await select(disk.read(), base, 'auto', async () => current), base)
  const fixed = { ...current, web: hash('d') }
  assert.deepEqual(await select(disk.read(), base, 'auto', async () => fixed), fixed)
  await assert.rejects(select(undefined, base, 'rollback'), /No previous/)
})
