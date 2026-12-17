import test from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mkdtempSync, realpathSync, rmSync, mkdirSync, writeFileSync, symlinkSync } from 'node:fs'
import { Journal } from '../src/connector/journal/index.ts'
import { desktopBinary, desktopApp } from '../src/ipc/desktop.ts'

test('Desktop requires the bundled app, a unique live writer and a matching rollout regardless of age', async (t) => {
  const profile = mkdtempSync(join(realpathSync(tmpdir()), 'myr-d-'))
  t.after(() => rmSync(profile, { recursive: true }))
  const outfile = join(profile, 'adapter.mjs')
  await build({
    entryPoints: ['client/src/connector/adapters/codex/desktop.ts'],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
  })
  const { snapshot, discover, desktopTitles } = await import(outfile)
  const id = crypto.randomUUID(),
    uid = process.getuid()
  const db = new (await import('node:sqlite')).DatabaseSync(join(profile, 'state_5.sqlite'))
  db.exec('CREATE TABLE threads(id TEXT,name TEXT,title TEXT,archived INT)')
  db.prepare('INSERT INTO threads VALUES(?,?,?,0)').run(id, 'Full native name', 'Private prompt')
  db.prepare('INSERT INTO threads VALUES(?,?,?,0)').run('other', null, 'Private prompt')
  db.close()
  assert.deepEqual([...desktopTitles(profile, new Set([id, 'other']))], [[id, 'Full native name']])
  const parent = desktopApp + 'MacOS/ChatGPT'
  mkdirSync(join(profile, 'sessions'))
  const path = join(profile, 'sessions', 'rollout-test-' + id + '.jsonl')
  const lock = join(profile, 'thread-writer-locks', id + '.lock')
  const inspect = async (cmd, args) => {
    if (cmd === '/bin/ps')
      return {
        stdout: args.includes('-U')
          ? uid + ' 44 43 ' + desktopBinary + '\n' + uid + ' 43 1 ' + parent + '\n'
          : desktopBinary + ' app-server',
      }
    return {
      stdout: [
        'p43',
        'ftxt',
        'n' + parent,
        'p44',
        'ftxt',
        'n' + desktopBinary,
        'f3',
        'n' + path,
        'f4',
        'n' + lock,
      ].join('\n'),
    }
  }
  const [chat] = await discover(profile, inspect)
  assert.equal(chat.id, id)
  for (const bad of [parent, lock, desktopBinary, 'app-server']) {
    assert.deepEqual(
      await discover(profile, async (...args) => ({
        stdout: (await inspect(...args)).stdout.replaceAll(bad, 'other'),
      })),
      [],
    )
  }
  const meta = {
    type: 'session_meta',
    payload: { id, timestamp: new Date(1000).toISOString(), source: 'vscode' },
  }
  const write = (...rows) =>
    writeFileSync(
      path,
      [meta, ...rows.map((payload) => ({ type: 'event_msg', payload }))]
        .map((x) => JSON.stringify(x))
        .join('\n') + '\n',
    )
  const item = { type: 'McpToolCall', tool: 'send', server: 'myrmivo', status: 'completed' }
  const event = { type: 'item_completed', thread_id: id, turn_id: 'turn', item }
  write(
    { type: 'task_complete' },
    { type: 'task_started' },
    { ...event, thread_id: 'other' },
    { type: 'user_message', message: JSON.stringify(event) },
  )
  assert.equal(snapshot(chat).busy, true)
  assert.equal(snapshot(chat).events.length, 0)
  assert.ok(snapshot(chat))
  write(event, { type: 'task_complete' })
  assert.equal(snapshot(chat).events.length, 1)
  assert.equal(snapshot(chat).busy, false)
  meta.payload.id = crypto.randomUUID()
  write(event)
  assert.equal(snapshot(chat), undefined)
  symlinkSync(path, path + '.link')
  assert.throws(() => snapshot({ ...chat, path: path + '.link' }, 0))
})

test('Desktop receipt survives restart, rejects other chats and retries only the acknowledgement', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'myr-j-'))
  t.after(() => rmSync(home, { recursive: true }))
  const path = join(home, 'journal.db')
  let j = new Journal(path)
  j.expectDesktop('nonce', 'a', 'd', 2)
  j.close()
  j = new Journal(path)
  const calls = []
  const ack = async (...args) => {
    calls.push(args)
  }
  await j.confirmDesktop('nonce', 'b', ack)
  await j.confirmDesktop('wrong', 'a', ack)
  await assert.rejects(
    j.confirmDesktop('nonce', 'a', async () => {
      throw Error('offline')
    }),
  )
  await j.confirmDesktop('nonce', 'a', ack)
  await j.confirmDesktop('nonce', 'a', ack)
  assert.deepEqual(calls, [['d', 2]])
  j.close()
})
