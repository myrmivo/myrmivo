import {
  chmodSync,
  readdirSync,
  rmdirSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readlinkSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  readFileSync,
} from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { installation } from '../../ipc/home.js'
import pkg from '../../../package.json' with { type: 'json' }

function ownedLink(path: string, pattern: RegExp) {
  if (!lstatSync(path, { throwIfNoEntry: false })) return
  const target = readlinkSync(path)
  if (!pattern.test(target)) throw Error('Refusing to overwrite an unrelated link')
  return target
}

const versionPattern = /^versions\/(\d+)\.(\d+)\.(\d+)$/
const cliPattern = /^\.\.\/current\/cli\.mjs$/

export function stage() {
  const { home } = installation(true)
  const root = dirname(fileURLToPath(import.meta.url))
  const version = 'versions/' + pkg.version
  const current = join(home, 'current')
  const entry = join(home, 'bin/myrmivo')
  const prior = ownedLink(current, versionPattern)
  const existing = ownedLink(entry, cliPattern)
  if (prior && prior.localeCompare(version, 'en', { numeric: true }) > 0)
    throw Error('Refusing downgrade')
  for (const dir of ['bin', 'versions', 'data', 'run', 'logs'])
    mkdirSync(join(home, dir), { recursive: true, mode: 0o700 })
  const target = join(home, version)
  const addon = 'native/' + process.platform + '-' + process.arch + '.node'
  const sources = [
    'cli.mjs',
    'connector.mjs',
    'skills.mjs',
    addon,
    ...(process.platform === 'darwin' ? ['native/image'] : []),
    'native/LICENSE',
    'compose.yaml',
  ]
  function source(file: string) {
    return file === 'compose.yaml' && !existsSync(join(root, file))
      ? join(root, '..', file)
      : join(root, file)
  }
  if (!existsSync(target)) {
    const temp = mkdtempSync(join(home, 'versions/.stage-'))
    mkdirSync(join(temp, 'native'))
    for (const file of sources) copyFileSync(source(file), join(temp, file))
    if (process.platform === 'darwin') chmodSync(join(temp, 'native/image'), 0o700)
    chmodSync(join(temp, 'cli.mjs'), 0o700)
    try {
      renameSync(temp, target)
    } catch (e) {
      if (!existsSync(target)) throw e
    }
  }
  for (const file of sources) {
    if (!readFileSync(source(file)).equals(readFileSync(join(target, file))))
      throw Error('Version contents differ')
  }
  function activate() {
    const selected = ownedLink(current, versionPattern)
    if (selected !== prior && selected !== version) throw Error('Installation changed during setup')
    if (prior !== version) {
      const next = join(home, '.next-' + randomUUID())
      symlinkSync(version, next)
      renameSync(next, current)
    }
    if (!existing) {
      try {
        symlinkSync('../current/cli.mjs', entry)
      } catch (e) {
        if (!ownedLink(entry, cliPattern)) throw e
      }
    }
  }
  function prune() {
    const versions = join(home, 'versions')
    for (const dir of readdirSync(versions, { withFileTypes: true })) {
      const candidate = 'versions/' + dir.name
      if (
        !dir.isDirectory() ||
        !versionPattern.test(candidate) ||
        candidate.localeCompare(version, 'en', { numeric: true }) >= 0
      )
        continue
      if (ownedLink(current, versionPattern) !== version)
        throw Error('Installation changed during cleanup')
      const old = join(home, candidate)
      if (!lstatSync(join(old, 'native'), { throwIfNoEntry: false })?.isDirectory()) continue
      const installed = sources.filter((f) => f !== 'native/image' || existsSync(join(old, f)))
      if (
        !installed.every((file) => lstatSync(join(old, file), { throwIfNoEntry: false })?.isFile())
      )
        continue
      if (
        readdirSync(old).length !== 5 ||
        readdirSync(join(old, 'native')).length !==
          installed.filter((f) => f.startsWith('native/')).length
      )
        continue
      for (const file of installed) unlinkSync(join(old, file))
      rmdirSync(join(old, 'native'))
      rmdirSync(old)
    }
  }
  return {
    activate,
    prune,
    target,
    previous: prior?.slice('versions/'.length),
    version: pkg.version,
  }
}

export function detach() {
  const { home } = installation()
  const entry = join(home, 'bin/myrmivo')
  const current = join(home, 'current')
  if (ownedLink(entry, cliPattern)) unlinkSync(entry)
  if (ownedLink(current, versionPattern)) unlinkSync(current)
}
