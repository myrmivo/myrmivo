import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { join, basename } from 'node:path'
import { constants, openSync, fstatSync, readSync, closeSync, realpathSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { desktopApp, desktopBinary } from '../../../ipc/desktop.js'
import { directoryEntry } from '../../identity/name.js'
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
export function snapshot(chat: Chat, since: number) {
  if (realpathSync(chat.path) !== chat.path) throw Error('Invalid rollout')
  const fd = openSync(chat.path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const stat = fstatSync(fd)
    if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.birthtimeMs < since) return
    const read = (pos: number, n: number) => {
      const buf = Buffer.alloc(n)
      if (readSync(fd, buf, 0, n, pos) !== n) throw Error('Rollout changed')
      return buf.toString()
    }
    const first = JSON.parse(read(0, Math.min(stat.size, 262144)).split('\n')[0])
    if (
      first.type !== 'session_meta' ||
      first.payload.id !== chat.id ||
      Date.parse(first.payload.timestamp) < since ||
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
        p.item.tool === 'send'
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
export function desktop(
  profile: string,
  since: number,
  labels: boolean,
  journal: Journal,
  api: ReturnType<typeof connection>,
  complete: (event: Event) => Promise<boolean>,
  cli: (id: string) => boolean,
  io = { discover, snapshot, empty, enqueue },
) {
  const active = new Set<string>()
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
    const views = new Map<string, ReturnType<typeof snapshot>>()
    for (const c of chats) {
      if (cli(c.id)) continue
      try {
        const view = io.snapshot(c, since)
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
      if (!active.has(id)) {
        const entry = directoryEntry('codex', view.cwd, undefined, labels)
        await sessions.register(id, {
          ...entry,
          description: entry.description.replace('Codex CLI', 'Codex Desktop'),
          busy,
        })
        active.add(id)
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
      if (!current || io.snapshot(current, since)?.busy !== false || !io.empty(profile, id)) return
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
