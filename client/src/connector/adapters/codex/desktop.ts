import { codexArchives, reconcileArchives } from '../archives.js'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, basename } from 'node:path'
import {
  constants,
  openSync,
  lstatSync,
  fstatSync,
  readSync,
  closeSync,
  realpathSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { desktopApp, desktopBinary } from '../../../ipc/desktop.js'
import { desktopEntry } from '../../identity/name.js'
import type { Event } from '../../identity/codex.js'
import { lifecycle, type connection } from '../../server/connection.js'
import { dispatch } from '../../delivery/dispatch.js'
import type { Journal } from '../../journal/index.js'
import { pollSessions } from '../../delivery/poll.js'

const run = promisify(execFile)
const options = { timeout: 3000, maxBuffer: 8 * 1024 * 1024, env: { LC_ALL: 'C' } }
type Chat = { id: string; path: string; pid: string }
export function heldChats(files: string[], profile: string, pid: string): Chat[] {
  const result: Chat[] = []
  const names = new Set(files)
  for (const path of names) {
    if (!path.startsWith(join(profile, 'sessions') + '/')) continue
    const id = basename(path).match(
      /^rollout-.*-([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/,
    )?.[1]
    if (id && names.has(join(profile, 'thread-writer-locks', id + '.lock')))
      result.push({ id, path, pid })
  }
  return result
}

export async function discover(
  profile: string,
  inspect: (
    path: string,
    args: string[],
    opts: typeof options,
  ) => Promise<{ stdout: string }> = run,
) {
  const uid = String(process.getuid?.())
  const ps = (
    await inspect('/bin/ps', ['-x', '-U', uid, '-ww', '-o', 'uid=,pid=,ppid=,comm='], options)
  ).stdout
  const procs = new Map<string, { parent: string; cmd: string }>()
  for (const line of ps.split('\n')) {
    const m = line.match(/^\s*(\d+)\s+(\d+)\s+(\d+)\s+(.+)$/)
    if (m && m[1] === uid) procs.set(m[2], { parent: m[3], cmd: m[4] })
  }
  const chats: Chat[] = []
  for (const [pid, p] of procs) {
    const parent = procs.get(p.parent)
    if (!parent?.cmd.startsWith(desktopApp) || p.cmd !== desktopBinary) continue
    const args = (
      await inspect('/bin/ps', ['-ww', '-p', pid, '-o', 'command='], options)
    ).stdout.trim()
    if (!/\sapp-server(\s|$)/.test(args) || /--listen[= ](?!stdio)/.test(args)) continue
    const raw = (
      await inspect(
        '/usr/sbin/lsof',
        ['-nP', '-a', '-u', uid, '-p', pid + ',' + p.parent, '-Fpfn'],
        options,
      )
    ).stdout
    let owner = '',
      fd = '',
      trusted = false,
      app = false
    const files: string[] = []
    for (const line of raw.split('\n')) {
      if (line.startsWith('p')) owner = line.slice(1)
      if (line.startsWith('f')) fd = line.slice(1)
      if (!line.startsWith('n')) continue
      const path = line.slice(1)
      if (fd === 'txt') {
        if (owner === pid && path === desktopBinary) trusted = true
        if (owner === p.parent && path.startsWith(desktopApp) && parent.cmd === path) app = true
      } else if (owner === pid && /^\d+$/.test(fd)) files.push(path)
    }
    if (trusted && app) chats.push(...heldChats(files, profile, pid))
  }
  return chats.filter((c) => chats.filter((x) => x.id === c.id).length === 1)
}

// Only inspect recent structured events of opted-in chats. Never use message text
// as evidence of a tool call, or accept a rollout opened through a symlink.
export function snapshot(chat: Chat) {
  if (realpathSync(chat.path) !== chat.path) throw Error('Invalid rollout')
  const fd = openSync(chat.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return
    const read = (pos: number, n: number) => {
      const buf = Buffer.alloc(n)
      if (readSync(fd, buf, 0, n, pos) !== n) throw Error('Rollout changed')
      return buf.toString()
    }
    const first = JSON.parse(read(0, Math.min(stat.size, 262144)).split('\n')[0])
    if (
      first.type !== 'session_meta' ||
      first.payload.id !== chat.id ||
      !Number.isFinite(Date.parse(first.payload.timestamp)) ||
      typeof first.payload.source === 'object'
    )
      return
    const offset = Math.max(0, stat.size - 2 ** 20)
    const lines = read(offset, stat.size - offset).split('\n')
    if (offset) lines.shift()
    if (lines.pop() !== '') throw Error('Incomplete rollout')
    let busy = true
    const events: Event[] = []
    const receipts: string[] = []
    for (const line of lines) {
      if (!line.includes('"event_msg"')) continue
      const { type, payload: p } = JSON.parse(line)
      if (type !== 'event_msg') continue
      if (
        p.type === 'item_completed' &&
        p.thread_id === chat.id &&
        p.item?.type === 'UserMessage'
      ) {
        const first = p.item.content?.[0]
        if (first?.type === 'text' && typeof first.text === 'string') {
          const marker = first.text.match(/^\[Myrmivo receipt ([a-f0-9-]{36})\]\n/)?.[1]
          if (marker) receipts.push(marker)
        }
      }
      if (p.type === 'task_started') busy = true
      if (p.type === 'task_complete' || p.type === 'turn_aborted') busy = false
      if (
        p.type === 'item_completed' &&
        p.thread_id === chat.id &&
        p.item?.type === 'McpToolCall' &&
        p.item.server === 'myrmivo' &&
        ['send', 'set_identity'].includes(p.item.tool)
      )
        events.push({
          threadId: chat.id,
          turnId: p.turn_id,
          item: { ...p.item, type: 'mcpToolCall' },
        })
    }
    return { busy, events, receipts, cwd: first.payload.cwd }
  } finally {
    closeSync(fd)
  }
}

export function empty(profile: string, id: string) {
  const file = join(profile, 'queue_1.sqlite')
  if (realpathSync(file) !== file) return false
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    return !db.prepare('SELECT 1 FROM queued_items WHERE thread_id=? LIMIT 1').get(id)
  } finally {
    db.close()
  }
}
export async function enqueue(profile: string, id: string, text: string, home = process.env.HOME) {
  await run(desktopBinary, ['queue', '--thread', id, '--message=' + text], {
    timeout: 5000,
    env: {
      HOME: home,
      PATH: '/usr/bin:/bin',
      CODEX_HOME: profile,
      CODEX_SQLITE_HOME: profile,
    },
  })
}

type Offer = {
  binding_id: string
  delivery_id: string
  message_id: string
  attempt: number
  expires_at: string
  author?: string
  body: string
}
// Prefer explicit native names. Never fall back to threads.title (which can be a prompt).
export function desktopTitles(profile: string, ids: Set<string>) {
  const titles = new Map<string, string>()
  if (!ids.size) return titles
  try {
    const fd = openSync(
      join(profile, 'session_index.jsonl'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const st = fstatSync(fd)
      if (!st.isFile() || st.uid !== process.getuid?.()) return titles
      const buf = Buffer.alloc(Math.min(st.size, 2 ** 20))
      const n = readSync(fd, buf, 0, buf.length, st.size - buf.length)
      const lines = buf.toString('utf8', 0, n).split('\n')
      if (st.size > buf.length) lines.shift()
      for (const line of lines) {
        if (!line) continue
        try {
          const row = JSON.parse(line)
          if (ids.has(row.id) && typeof row.thread_name === 'string')
            titles.set(row.id, row.thread_name)
        } catch {
          /* incomplete or unsupported record */
        }
      }
    } finally {
      closeSync(fd)
    }
  } catch {
    /* optional metadata */
  }
  try {
    const path = join(profile, 'state_5.sqlite')
    const stat = lstatSync(path, { throwIfNoEntry: false })
    if (stat?.isFile() && stat.uid === process.getuid?.()) {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        const query = db.prepare('SELECT name FROM threads WHERE id=? AND archived=0')
        for (const id of ids) {
          const name = query.get(id)?.name
          if (typeof name === 'string' && name.trim()) titles.set(id, name)
        }
      } finally {
        db.close()
      }
    }
  } catch {
    /* Older clients may only expose the index. */
  }
  return titles
}

export function desktop(
  profile: string,
  labels: boolean,
  journal: Journal,
  api: ReturnType<typeof connection>,
  complete: (event: Event) => Promise<boolean>,
  cli: (id: string) => boolean,
  io = { discover, snapshot, empty, enqueue },
) {
  const active = new Map<string, string>()
  const sessions = lifecycle(api)
  let stopped = false,
    errors = 0,
    verified = 0
  async function poll() {
    let chats: Chat[] = []
    try {
      chats = await io.discover(profile)
    } catch {
      errors++
    }
    const metadata = await reconcileArchives(
      api,
      'codex',
      (ids) => codexArchives(profile, ids),
      chats.map((c) => c.id),
    )
    const views = new Map<string, ReturnType<typeof snapshot>>()
    for (const c of chats) {
      if (cli(c.id) || metadata.get(c.id) !== false) continue
      try {
        const view = io.snapshot(c)
        if (view) views.set(c.id, view)
      } catch {
        errors++
      }
    }
    for (const id of active.keys())
      if (!views.has(id)) {
        active.delete(id)
        if (!cli(id)) sessions.remove(id)
      }
    errors += await sessions.flush()
    const titles = labels ? desktopTitles(profile, new Set(views.keys())) : undefined
    errors += await pollSessions(chats, async (c) => {
      const id = c.id
      const view = views.get(id)
      if (!view || stopped || cli(id)) return
      let busy = true
      try {
        busy = view.busy || !io.empty(profile, id)
      } catch {
        errors++
      }
      const entry = desktopEntry(view.cwd, titles?.get(id), labels)
      if (active.get(id) !== JSON.stringify(entry)) {
        await sessions.register(id, { ...entry, busy, desktop: true })
        active.set(id, JSON.stringify(entry))
      } else await sessions.presence(id, { busy }, () => active.delete(id))
      if (stopped || cli(id)) return
      for (const event of view.events) if (await complete(event)) verified++
      errors += await pollSessions(new Set(view.receipts), async (marker) =>
        journal.confirmDesktop(marker, id, async (delivery_id, attempt) => {
          await api('delivery.status', id, { delivery_id, attempt, state: 'delivered' })
        }),
      )
      if (busy || stopped) return
      const offer = (await api('sync', id, { journal_id: journal.id })) as Offer | null
      if (!offer || offer.binding_id !== id) return
      const current = (await io.discover(profile)).find(
        (x) => x.id === id && x.pid === c.pid && x.path === c.path,
      )
      if (
        !current ||
        codexArchives(profile, [id]).get(id) !== false ||
        io.snapshot(current)?.busy !== false ||
        !io.empty(profile, id)
      )
        return
      const item = {
        session: id,
        binding: id,
        delivery: offer.delivery_id,
        attempt: offer.attempt,
        expires: Date.parse(offer.expires_at),
      }
      await dispatch(
        journal,
        item,
        () => ({ ...item, busy: false, online: !stopped && !cli(id) && active.has(id) }),
        async () => {
          const nonce = randomUUID()
          journal.expectDesktop(nonce, id, offer.delivery_id, offer.attempt)
          const marker = '[Myrmivo receipt ' + nonce + ']'
          await io.enqueue(
            profile,
            id,
            marker +
              '\n[Myrmivo #general ' +
              offer.message_id +
              ' from ' +
              (offer.author ? '@' + offer.author : 'owner') +
              ']\n' +
              offer.body,
          )
          return 'accepted'
        },
        async (delivery_id, binding, state) => {
          await api('delivery.status', binding, { delivery_id, attempt: offer.attempt, state })
        },
      )
    })
  }
  let timer: NodeJS.Timeout
  async function tick() {
    try {
      await poll()
    } catch {
      errors++
    }
    if (!stopped)
      timer = setTimeout(() => {
        running = tick()
      }, 1500)
  }
  let running = tick()
  return {
    has: (id: string) => active.has(id) && !stopped,
    status: () => ({ loaded: active.size, errors, verified }),
    async stop() {
      stopped = true
      clearTimeout(timer)
      await running
      for (const id of active.keys()) if (!cli(id)) sessions.remove(id)
      await sessions.flush()
    },
  }
}
