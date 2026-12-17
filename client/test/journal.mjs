import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Journal } from '../src/connector/journal/index.ts'
test('restart never authorizes a second handoff', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'myrmivo-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'journal.db')
  let j = new Journal(file)
  assert.ok(j.begin('1', 'old'))
  assert.ok(j.begin('2', 'old'))
  j.record('2', 'old', 'accepted')
  j.close()
  j = new Journal(file)
  assert.equal(j.begin('1', 'new'), false)
  assert.equal(j.begin('2', 'old'), false)
  assert.throws(() => j.record('2', 'new', 'confirmed'))
  j.record('1', 'old', 'uncertain')
  j.record('2', 'old', 'confirmed')
  assert.deepEqual(
    j.pending().map((r) => r.state),
    ['uncertain'],
  )
  assert.equal(j.begin('1', 'old'), false)
  j.close()
})
test('restart retries only acknowledgements and preserves deduplication', async () => {
  const j = new Journal(':memory:')
  j.begin('1', 'old')
  j.begin('2', 'old')
  j.record('2', 'old', 'accepted')
  j.recover()
  const seen = []
  await j.reconcile(async (...args) => {
    seen.push(args)
    if (args[1] === '2') throw Error('offline')
  })
  assert.deepEqual(seen.sort(), [
    ['old', '1', 'uncertain'],
    ['old', '2', 'queued'],
  ])
  assert.equal(j.pending().length, 1)
  await j.reconcile(async (...args) => assert.deepEqual(args, ['old', '2', 'queued']))
  assert.equal(j.pending().length, 0)
  assert.equal(j.begin('1', 'old'), false)
  assert.equal(j.begin('2', 'old'), false)
  j.close()
})
test('journal identity survives restart and differs after a fresh install', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'myrmivo-'))
  t.after(() => rmSync(dir, { recursive: true }))
  const file = join(dir, 'journal.db')
  const first = new Journal(file)
  const id = first.id
  first.close()
  const reopened = new Journal(file)
  assert.equal(reopened.id, id)
  const other = new Journal(':memory:')
  assert.notEqual(other.id, id)
  other.close()
  reopened.close()
})
test('a late ACK after recovery is idempotent only for its own binding and attempt', async () => {
  const db = new Journal(':memory:')
  assert.ok(db.begin('d:2', 'agent'))
  db.record('d:2', 'agent', 'delivered')
  await db.reconcile(async () => {})
  db.record('d:2', 'agent', 'confirmed')
  assert.throws(() => db.record('d:2', 'other', 'confirmed'))
  assert.throws(() => db.record('d', 'agent', 'confirmed'))
  assert.equal(db.begin('d:2', 'agent'), false)
  assert.deepEqual(db.pending(), [])
  db.close()
})
