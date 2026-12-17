import { fileURLToPath } from 'node:url'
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
export class MissingImage extends Error {
  constructor() {
    super('Claude executable unavailable. Restart this Claude session.')
  }
}

async function signedClaude(pid: number) {
  try {
    await execute('/usr/bin/codesign', ['--verify', '-R=' + requirement, String(pid)], {
      timeout: 8000,
      env: { LC_ALL: 'C' },
    })
  } catch (error) {
    const failure = error as { code?: number; stderr?: string }
    if (failure.code === 1 && failure.stderr?.trim() === pid + ': No such file or directory')
      throw new MissingImage()
    throw new ImageFailure(
      failure.code === 1 || failure.code === 3 ? 'unverified' : 'inspection_failed',
    )
  }
}

function processImage(pid: number) {
  if (process.platform !== 'darwin') throw Error('Unsupported platform')
  const output = run(fileURLToPath(new URL('./native/image', import.meta.url)), [String(pid)])
  return parseImage(pid, output)
}

export class ImageFailure extends Error {
  readonly reason: 'inactive' | 'unverified' | 'inspection_failed'
  constructor(reason: ImageFailure['reason']) {
    super(reason)
    this.reason = reason
  }
}
export function parseImage(pid: number, output: string) {
  for (const reason of ['inactive', 'unverified', 'inspection_failed'] as const)
    if (output === pid + ' ' + reason) throw new ImageFailure(reason)
  const match = /^(\d+) (\d+\.\d{6} [0-9a-f]{40}) ([01])$/.exec(output)
  if (!match || match[1] !== String(pid)) throw Error('Unknown executable')
  return { key: pid + ' ' + match[2], desktop: match[3] === '1' }
}

// Recheck the process lifetime and kernel code directory hash on every use.
export function claudeVerifier(inspect = processImage, verify = signedClaude) {
  const valid = new Map<number, { key: string; until: number }>()
  async function check(pid: number) {
    if (!Number.isSafeInteger(pid) || pid <= 1) throw Error('Invalid PID')
    const before = inspect(pid)
    const cached = valid.get(pid)
    if (cached?.key === before.key && cached.until > Date.now()) return before
    if (cached?.key !== before.key) valid.delete(pid)
    try {
      await verify(pid)
    } catch (error) {
      // Only a missing executable may extend an existing verification. The
      // kernel still checks CS_VALID, owner, start time and CDHash every time.
      if (
        !(error instanceof MissingImage) ||
        cached?.key !== before.key ||
        valid.get(pid) !== cached
      ) {
        valid.delete(pid)
        throw error
      }
    }
    if (inspect(pid).key !== before.key) {
      valid.delete(pid)
      throw Error('Claude process changed')
    }
    if (valid.size >= 256 && !valid.has(pid)) valid.delete(valid.keys().next().value!)
    valid.set(pid, { key: before.key, until: Date.now() + 300000 })
    return before
  }
  const pending = new Map<number, Promise<unknown>>()
  return async (pid: number) => {
    const previous = pending.get(pid)
    const result = previous
      ? previous.then(
          () => check(pid),
          () => check(pid),
        )
      : check(pid)
    pending.set(pid, result)
    try {
      return await result
    } finally {
      if (pending.get(pid) === result) pending.delete(pid)
    }
  }
}
