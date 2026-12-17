import { promisify } from 'node:util'
import { execFile, execFileSync } from 'node:child_process'
import type { Socket } from 'node:net'
function run(bin: string, args: string[]) {
  return execFileSync(bin, args, {
    encoding: 'utf8',
    timeout: 1500,
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim()
}
function sockets(pid: number) {
  if (process.platform !== 'darwin' || !Number.isSafeInteger(pid) || pid <= 1)
    throw Error('Unsupported peer')
  return run('/usr/sbin/lsof', ['-nP', '-a', '-U', '-p', String(pid)])
    .split('\n')
    .slice(1)
    .map((l) => l.trim().split(/\s+/))
}
// On macOS lsof exposes the connected client endpoint's destination as
// the kernel address of the accepted socket. A claimed PID alone is insufficient.
export function checkPeer(socket: Socket, pid: number, outbound = false) {
  const fd = (socket as unknown as { _handle?: { fd: number } })._handle?.fd
  if (fd === undefined || socket.destroyed) throw Error('Missing socket')
  const local = sockets(process.pid).filter((row) => row[3] === fd + 'u')
  if (local.length !== 1 || !/^0x[0-9a-f]+$/.test(local[0][5])) throw Error('Ambiguous socket')
  const matches = sockets(pid).filter((row) =>
    outbound ? local[0].at(-1) === '->' + row[5] : row.at(-1) === '->' + local[0][5],
  )
  if (matches.length !== 1 || socket.destroyed) throw Error('Unverified peer')
}
export function parentSession(pid: number, known: Set<number>) {
  const found: number[] = []
  for (let i = 0; i < 16 && pid > 1; i++) {
    if (known.has(pid)) found.push(pid)
    const parent = Number(run('/bin/ps', ['-p', String(pid), '-o', 'ppid=']))
    if (!Number.isSafeInteger(parent)) throw Error('Invalid parent')
    pid = parent
  }
  if (found.length !== 1) throw Error('No unique session')
  return found[0]
}

const execute = promisify(execFile)
const requirement =
  'anchor apple generic and identifier "com.anthropic.claude-code" and certificate leaf[subject.OU] = "Q6L2SF6YDW" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists'

// Ask macOS about the running code, not a path chosen by the session or PATH.
async function signedClaude(pid: number) {
  await execute('/usr/bin/codesign', ['--verify', '-R=' + requirement, String(pid)], {
    timeout: 8000,
    env: { LC_ALL: 'C' },
  })
}

function processImage(pid: number) {
  if (process.platform !== 'darwin') throw Error('Unsupported platform')
  const started = run('/bin/ps', ['-p', String(pid), '-o', 'lstart='])
  const files = run('/usr/sbin/lsof', [
    '-nP',
    '-a',
    '-u',
    String(process.getuid?.()),
    '-p',
    String(pid),
    '-d',
    'txt',
    '-FfDin',
  ])
  const main = /^p(\d+)\nftxt\nD(0x[0-9a-f]+)\ni(\d+)\nn(\/[^\n]+)/i.exec(files)
  if (!started || !main || main[1] !== String(pid)) throw Error('Unknown executable')
  return {
    key: started + '\n' + main[0],
    desktop: main[4].endsWith('/claude.app/Contents/MacOS/claude'),
  }
}

// Recheck the process lifetime and mapped inode on each use. Never cache a PID alone.
export function claudeVerifier(inspect = processImage, verify = signedClaude) {
  const valid = new Map<number, { key: string; until: number }>()
  return async (pid: number) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Invalid PID')
    const before = inspect(pid)
    const cached = valid.get(pid)
    if (cached?.key === before.key && cached.until > Date.now()) return before
    valid.delete(pid)
    await verify(pid)
    if (inspect(pid).key !== before.key) throw Error('Claude process changed')
    if (valid.size >= 256) valid.clear()
    valid.set(pid, { key: before.key, until: Date.now() + 300000 })
    return before
  }
}
