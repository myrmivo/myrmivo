import test from 'node:test'
import assert from 'node:assert/strict'
import { claudeVerifier } from '../src/connector/identity/peer.ts'

test('Claude trust follows the signed process, not its path or PID alone', async () => {
  let key = 'old-cli'
  let attempts = 0
  const verify = claudeVerifier(
    () => ({ key, desktop: key === 'desktop' }),
    async () => {
      attempts++
      if (key === 'unsigned') throw Error('untrusted')
    },
  )
  assert.equal((await verify(30)).desktop, false)
  await verify(30)
  assert.equal(attempts, 1)
  key = 'desktop'
  assert.equal((await verify(30)).desktop, true)
  assert.equal(attempts, 2)
  key = 'unsigned'
  await assert.rejects(verify(30), /untrusted/)
  await assert.rejects(verify(30), /untrusted/)
  assert.equal(attempts, 4)
  for (const pid of [0, -1, 1, NaN, 1.5, '30']) await assert.rejects(verify(pid), /Invalid PID/)
})

test('a process change during signature verification never populates the cache', async () => {
  let key = 'original'
  const verify = claudeVerifier(
    () => ({ key, desktop: false }),
    async () => {
      if (key === 'replacement') throw Error('untrusted')
      key = 'replacement'
    },
  )
  await assert.rejects(verify(32), /process changed/)
  await assert.rejects(verify(32), /untrusted/)
})

test(
  'macOS rejects the actual Node process as Claude',
  { skip: process.platform !== 'darwin' },
  async () => {
    const { execFileSync } = await import('node:child_process')
    const { parseImage } = await import('../src/connector/identity/peer.ts')
    const inspect = (pid) =>
      parseImage(
        pid,
        execFileSync('client/dist/native/image', [String(pid)], { encoding: 'utf8' }).trim(),
      )
    await assert.rejects(claudeVerifier(inspect)(process.pid))
  },
)

test('kernel image records are exact, scoped to one process and contain no paths', async () => {
  const { parseImage } = await import('../src/connector/identity/peer.ts')
  const key = '32 1797258087.314014 ' + 'a'.repeat(40)
  assert.deepEqual(parseImage(32, key + ' 1'), { key, desktop: true })
  for (const text of [key, key + ' 2', key + ' 0\n' + key + ' 1', key.replace('32 ', '31 ') + ' 0'])
    assert.throws(() => parseImage(32, text))
})

test('unlinked code survives expiry only for the already verified live image', async (t) => {
  const { MissingImage } = await import('../src/connector/identity/peer.ts')
  t.mock.timers.enable({ apis: ['Date'], now: 100 })
  let key = 'initial',
    failure,
    checks = 0
  const verify = claudeVerifier(
    () => ({ key, desktop: false }),
    async () => {
      checks++
      if (failure) throw failure
    },
  )
  await verify(33)
  failure = new MissingImage()
  t.mock.timers.tick(301000)
  await verify(33)
  assert.equal(checks, 2)
  await assert.rejects(verify(34), MissingImage)
  key = 'new process'
  await assert.rejects(verify(33), MissingImage)
  failure = null
  await verify(33)
  t.mock.timers.tick(301000)
  failure = Error('bad signature')
  await assert.rejects(verify(33), /bad signature/)
  failure = new MissingImage()
  await assert.rejects(verify(33), MissingImage)
})
