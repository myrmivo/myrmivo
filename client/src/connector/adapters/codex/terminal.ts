import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { realpathSync } from 'node:fs'

type Terminal = { cwd: string; start: number; resume?: string }
type Chat = { id: string; cwd: string; created: number }

// Display only. The daemon, not this estimate, decides whether the chat
// is reachable. Never guess between overlapping terminal launches.
export function matchTerminals(chats: Chat[], terminals: Terminal[]) {
  const matches = chats.map((chat) =>
    terminals.filter((t) =>
      t.resume
        ? t.resume === chat.id
        : t.cwd === chat.cwd && t.start <= chat.created && chat.created - t.start < 15000,
    ),
  )
  const result = new Set<string>()
  matches.forEach((list, i) => {
    if (list.length === 1 && matches.filter((other) => other.includes(list[0])).length === 1)
      result.add(chats[i].id)
  })
  return result
}
const run = async (cmd: string, args: string[]) =>
  (
    await promisify(execFile)(cmd, args, {
      timeout: 1800,
      maxBuffer: 2 ** 21,
      env: { LC_ALL: 'C' },
    })
  ).stdout

export async function terminals(socket: string): Promise<Terminal[]> {
  try {
    const path = realpathSync(socket)
    const raw = await run('/usr/sbin/lsof', [
      '-nP',
      '-a',
      '-u',
      String(process.getuid?.()),
      '-c',
      'codex',
      '-U',
      '-Fpfcdn',
    ])
    const endpoints = new Set<string>()
    const peers = new Map<string, string>()
    let pid = '',
      device = ''
    for (const line of raw.split('\n')) {
      if (line.startsWith('p')) pid = line.slice(1)
      if (line.startsWith('f')) device = ''
      if (line.startsWith('d')) device = line.slice(1)
      if (line === 'n' + path && device) endpoints.add(device)
      if (line.startsWith('n->')) peers.set(line.slice(3), pid)
    }
    const ids = [
      ...new Set(
        [...endpoints]
          .map((d) => peers.get(d))
          .filter((id): id is string => !!id && /^\d+$/.test(id)),
      ),
    ]
    if (!ids.length) return []
    const args = ['-p', ids.join(',')]
    const files = await run('/usr/sbin/lsof', ['-nP', '-a', ...args, '-d', 'cwd,0', '-Fpfn'])
    const dirs = new Map<string, string>(),
      tty = new Set<string>()
    let fd = ''
    for (const line of files.split('\n')) {
      if (line.startsWith('p')) pid = line.slice(1)
      if (line.startsWith('f')) fd = line.slice(1)
      if (fd === '0' && line.startsWith('n/dev/tty')) tty.add(pid)
      if (fd === 'cwd' && line.startsWith('n/')) dirs.set(pid, line.slice(1))
    }
    const times = await run('/bin/ps', [...args, '-o', 'pid=,lstart=,command='])
    const out: Terminal[] = []
    for (const line of times.trim().split('\n')) {
      const [id, ...parts] = line.trim().split(/\s+/)
      const date = parts.slice(0, 5)
      const argv = parts.slice(5)
      if (argv.some((x) => ['exec', 'app-server', 'queue'].includes(x))) continue
      const i = argv.indexOf('resume')
      const resume = i < 0 ? undefined : argv[i + 1]?.toLowerCase()
      if (i >= 0 && !resume) continue
      const cwd = dirs.get(id)
      if (tty.has(id) && cwd) out.push({ cwd, resume, start: Date.parse(date.join(' ')) })
    }
    return out
  } catch {
    return []
  }
}
