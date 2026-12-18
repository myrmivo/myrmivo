import { constants, lstatSync } from 'node:fs'
import { lstat, open, readdir, realpath } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { connection } from '../server/connection.js'

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i
// Missing or unreadable metadata gives no evidence of either state.
export function codexArchives(profile: string, ids: Iterable<string>) {
  const states = new Map<string, boolean>()
  const path = join(profile, 'state_5.sqlite')
  try {
    const stat = lstatSync(path)
    if (!stat.isFile() || stat.uid !== process.getuid?.()) return states
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      const query = db.prepare('SELECT archived FROM threads WHERE id=?')
      for (const id of ids) {
        const archived = query.get(id)?.archived
        if (archived === 0 || archived === 1) states.set(id, archived === 1)
      }
    } finally {
      db.close()
    }
  } catch {
    states.clear()
  }
  return states
}

type Entry = { id: string; archived: boolean; key: string }
export function claudeArchives(root: string) {
  const cache = new Map<string, Entry>()
  async function metadata(path: string) {
    const st = await lstat(path, { bigint: true })
    if (!st.isFile() || st.uid !== BigInt(process.getuid!()) || st.size > 2097152n) return
    const key = [st.dev, st.ino, st.ctimeNs, st.size].join(':')
    const old = cache.get(path)
    if (old?.key === key) return old
    cache.delete(path)
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const current = await file.stat({ bigint: true })
      if (current.dev !== st.dev || current.ino !== st.ino || current.ctimeNs !== st.ctimeNs) return
      const { cliSessionId: id, isArchived: archived } = JSON.parse(await file.readFile('utf8'))
      if (typeof id !== 'string' || !uuid.test(id) || typeof archived !== 'boolean') return
      const entry = { id, archived, key }
      cache.set(path, entry)
      return entry
    } finally {
      await file.close()
    }
  }
  async function children(dir: string) {
    const stat = await lstat(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid?.())
      throw Error('Untrusted metadata directory')
    return readdir(dir, { withFileTypes: true })
  }
  return async function scan() {
    const result = new Map<string, boolean>()
    const seen = new Set<string>()
    const files: string[] = []
    try {
      if ((await realpath(root)) !== root) return result
      for (const account of await children(root)) {
        if (!account.isDirectory() || !uuid.test(account.name)) continue
        for (const workspace of await children(join(root, account.name))) {
          if (!workspace.isDirectory() || !uuid.test(workspace.name)) continue
          const dir = join(root, account.name, workspace.name)
          for (const f of await children(dir))
            if (f.isFile() && f.name.startsWith('local_') && f.name.endsWith('.json'))
              files.push(join(dir, f.name))
        }
      }
      const live = new Set(files)
      for (const path of cache.keys()) if (!live.has(path)) cache.delete(path)
      for (let i = 0; i < files.length; i += 16) {
        for (const row of await Promise.allSettled(files.slice(i, i + 16).map(metadata))) {
          if (row.status !== 'fulfilled' || !row.value) continue
          const { id, archived } = row.value
          if (seen.has(id)) result.delete(id)
          else result.set(id, archived)
          seen.add(id)
        }
      }
    } catch {
      result.clear()
    }
    return result
  }
}

// Only reconcile IDs already registered through a verified session.
// Never export the local directory of historical conversations.
export async function reconcileArchives(
  api: ReturnType<typeof connection>,
  family: 'claude' | 'codex',
  read: (ids: string[]) => Map<string, boolean> | Promise<Map<string, boolean>>,
  live: string[],
) {
  const tracked = (await api('session.tracked', '', { family })) as Record<string, boolean> | null
  const ids = [...new Set([...Object.keys(tracked ?? {}), ...live])]
  const states = ids.length ? await read(ids) : new Map<string, boolean>()
  for (const [id, previous] of Object.entries(tracked ?? {})) {
    const archived = states.get(id)
    if (archived !== undefined && archived !== previous)
      await api('session.archive', id, { family, archived })
  }
  return states
}
