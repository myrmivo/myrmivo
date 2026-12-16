import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { join, isAbsolute } from 'node:path'

export function installation(create = false) {
  const path = process.env.MYRMIVO_HOME
  if (!path || !isAbsolute(path))
    throw Error('Set MYRMIVO_HOME to a private absolute test directory')
  if (create) mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0)
    throw Error('Unsafe installation directory')
  const home = realpathSync(path)
  if (create)
    for (const dir of ['run', 'data']) mkdirSync(join(home, dir), { recursive: true, mode: 0o700 })
  const socketPath = join(home, 'run', 'connector.sock')
  if (Buffer.byteLength(socketPath) > 100) throw Error('Installation path too long')
  return { home, socketPath }
}
