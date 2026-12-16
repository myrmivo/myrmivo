import { realpathSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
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
export function claudeProcess(pid: number) {
  const binary = realpathSync(run('/usr/bin/which', ['claude']))
  const images = run('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-Fn'])
  return images.split('\n').includes('n' + binary)
}
