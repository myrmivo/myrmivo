import { receipt } from '../src/connector/adapters/claude-code/receipt.ts'
import { Journal } from '../src/connector/journal/index.ts'
import { appendFileSync, mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import assert from 'node:assert/strict'
test('receipt requires new matching user event and retries delivered ACK', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'myr-'))
  const file = join(dir, 'session.jsonl')
  const event = JSON.stringify({
    sessionId: 'a',
    type: 'user',
    message: { role: 'user', content: 'receipt-123' },
  })
  writeFileSync(file, event + '\n')
  const watcher = receipt(file, 'a', 'receipt-123')
  t.after(() => {
    watcher.close()
    rmSync(dir, { recursive: true })
  })
  appendFileSync(
    file,
    event.replace('"a"', '"b"') +
      '\n' +
      event.replace('"user"', '"queue-operation"') +
      '\n' +
      event.slice(0, 20),
  )
  let done = false
  const observed = watcher.received().then((x) => {
    done = true
    return x
  })
  await new Promise((resolve) => setTimeout(resolve, 150))
  assert.equal(done, false)
  appendFileSync(file, event.slice(20) + '\n')
  assert.ok(await observed)
  const db = new Journal(':memory:')
  db.begin('d', 'a')
  db.record('d', 'a', 'delivered')
  db.recover()
  const results = []
  await db.reconcile(async (...args) => results.push(args))
  assert.deepEqual(results, [['a', 'd', 'delivered']])
  db.close()
})
