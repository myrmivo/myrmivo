import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, realpathSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import {
  claudeArchives,
  codexArchives,
  reconcileArchives,
} from '../src/connector/adapters/archives.ts'

function profile(t) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), 'myr-archive-'))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  return home
}
test('Claude archive metadata is explicit, unique and reversible; errors are not archive signals', async (t) => {
  const root = profile(t),
    id = randomUUID(),
    dir = join(root, randomUUID(), randomUUID())
  mkdirSync(dir, { recursive: true })
  const scan = claudeArchives(root)
  const path = join(dir, 'local_test.json')
  const write = (archived) =>
    writeFileSync(
      path,
      JSON.stringify({ cliSessionId: id, isArchived: archived, title: 'untouched' }),
    )
  write(false)
  assert.equal((await scan()).get(id), false)
  write(true)
  assert.equal((await scan()).get(id), true)
  write('true')
  assert.equal((await scan()).size, 0)
  writeFileSync(path, '{')
  assert.equal((await scan()).size, 0)
  write(true)
  writeFileSync(
    join(dir, 'local_other.json'),
    JSON.stringify({ cliSessionId: id, isArchived: false }),
  )
  assert.equal((await scan()).size, 0)
  rmSync(path)
  symlinkSync(join(dir, 'local_other.json'), path)
  assert.equal((await scan()).get(id), false)
})
test('Codex checks only known IDs, never registers histories or unarchives on missing data', async (t) => {
  const root = profile(t),
    id = randomUUID(),
    other = randomUUID(),
    unknown = randomUUID()
  const db = new DatabaseSync(join(root, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, archived INTEGER)')
  for (const row of [id, other]) db.prepare('INSERT INTO threads VALUES(?,1)').run(row)
  const calls = []
  const api = async (type, binding, payload) => {
    if (type === 'session.tracked') return { [id]: false, [unknown]: true }
    calls.push({ type, binding, ...payload })
  }
  await reconcileArchives(api, 'codex', (ids) => codexArchives(root, ids), [other])
  assert.deepEqual(calls, [
    { type: 'session.archive', binding: id, family: 'codex', archived: true },
  ])
  db.prepare('UPDATE threads SET archived=0 WHERE id=?').run(id)
  assert.equal(codexArchives(root, [id]).get(id), false)
  db.close()
})

test('Codex never queues an offer if the writer unloads or the chat is archived during sync', async (t) => {
  const root = profile(t),
    id = randomUUID(),
    db = new DatabaseSync(join(root, 'state_5.sqlite'))
  t.after(() => db.close())
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY, archived INTEGER)')
  db.prepare('INSERT INTO threads VALUES(?,0)').run(id)
  const { build } = await import('esbuild')
  const outfile = join(root, 'desktop.mjs')
  await build({
    entryPoints: ['client/src/connector/adapters/codex/desktop.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
  })
  const { desktop } = await import(outfile)
  const { Journal } = await import('../src/connector/journal/index.ts')
  for (const action of ['unload', 'archive']) {
    let loaded = true,
      queued = 0,
      offers = 0
    const io = {
      discover: async () => (loaded ? [{ pid: '123', path: 'x', id }] : []),
      snapshot: () => ({ busy: false, events: [], receipts: [] }),
      empty: () => true,
      enqueue: async () => {
        queued++
      },
    }
    const api = async (type) => {
      if (type === 'sync') {
        offers++
        if (action === 'unload') loaded = false
        else db.prepare('UPDATE threads SET archived=1 WHERE id=?').run(id)
        return {
          delivery_id: randomUUID(),
          attempt: 1,
          binding_id: id,
          message_id: randomUUID(),
          body: 'test',
          expires_at: new Date(Date.now() + 30000).toISOString(),
        }
      }
    }
    const adapter = desktop(
      root,
      false,
      new Journal(':memory:'),
      api,
      async () => false,
      () => false,
      io,
    )
    try {
      for (let i = 0; i < 50 && !offers; i++) await new Promise((r) => setTimeout(r, 10))
      assert.equal(offers, 1)
    } finally {
      await adapter.stop()
    }
    assert.equal(queued, 0)
    assert.equal(adapter.status().errors, 0)
  }
})
