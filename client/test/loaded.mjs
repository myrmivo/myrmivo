import test from 'node:test'
import assert from 'node:assert/strict'
import { loadedThreads } from '../src/connector/adapters/codex/loaded.ts'

test('subscription recheck includes later pages and skips unloaded threads', async () => {
  const first = Array.from({ length: 100 }, (_, i) => String(i))
  const page = async (cursor) =>
    cursor === null
      ? { data: first, nextCursor: 'more' }
      : { data: ['100'], nextCursor: null }
  assert.equal((await loadedThreads(page)).size, 101)
  assert.ok((await loadedThreads(page, '100')).has('100'))
  assert.ok(!(await loadedThreads(page, 'gone')).has('gone'))
  await assert.rejects(loadedThreads(async () => ({ data: [], nextCursor: 'loop' })), /Repeated/)
})
