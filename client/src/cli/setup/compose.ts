import { health } from '../../connector/server/health.js'
import { checkMcpPort } from './port.js'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import native from 'fs-native-extensions'
import { installation } from '../../ipc/home.js'
import { control } from '../../ipc/client.js'

import { bundled, image, same, select, services, storage, type Images } from './images.js'
import { checkDocker, dockerError, readinessError, stoppedContainers } from './docker.js'
import { pullApp } from './pull.js'
import type { stage } from './versions.js'

function compose(home: string, cmd: string[], directory = join(home, 'current')) {
  const file = join(home, '.env')
  if (!existsSync(file)) {
    const content = ['DB_PASSWORD', 'OWNER_TOKEN', 'CONNECTOR_TOKEN']
      .map((key) => 'MYRMIVO_' + key + '=' + randomBytes(32).toString('hex'))
      .join('\n')
    writeFileSync(file, content + '\n', { flag: 'wx', mode: 0o600 })
  }
  const config = parseEnv(readFileSync(file, 'utf8'))
  const project = 'myrmivo-' + createHash('sha256').update(home).digest('hex').slice(0, 16)
  const args = [
    'compose',
    '--project-name',
    project,
    '--env-file',
    file,
    '-f',
    join(directory, 'compose.yaml'),
    ...cmd,
  ]
  const env = { ...process.env, ...config }
  if (cmd[0] === 'pull' && (cmd[1] === 'app' || cmd[1] === 'web')) {
    pullApp(home, env, args, readFileSync(join(directory, 'compose.yaml'), 'utf8'))
    return { config, stdout: '' }
  }
  const output = spawnSync('docker', args, {
    cwd: home,
    env,
    stdio: cmd[0] === 'logs' || cmd[0] === 'ps' ? 'pipe' : ['ignore', 'ignore', 'pipe'],
    encoding: 'utf8',
    timeout: 120000,
  })
  if (cmd[0] === 'logs') {
    const diagnostic = (output.stdout + '\n' + output.stderr).match(
      /database migration failed(?: version=\d+)?(?: SQLSTATE=[A-Z0-9]{5})?(?: duplicate relation)?/,
    )
    return { config, stdout: diagnostic?.[0] }
  } else if (output.status !== 0)
    throw dockerError('Docker Compose failed during ' + cmd[0], output, env)
  return { config, stdout: output.stdout }
}

async function exclusive(home: string, operation: () => void | Promise<void>) {
  const fd = openSync(
    join(home, 'run/connector.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    const end = Date.now() + 15000
    while (!native.tryLock(fd)) {
      if (Date.now() > end) throw Error('Connector still running, leaving Compose unchanged')
      await delay(250)
    }
    await operation()
  } finally {
    closeSync(fd)
  }
}

export async function managedStop() {
  const { home } = installation()
  if (!existsSync(join(home, 'current/compose.yaml'))) return
  return updateLock(async () => {
    const status = await control('status')
    if (status.state !== 'unreachable') await control('stop')
    await exclusive(home, () => {
      compose(home, ['stop'])
    })
  })
}

function openChat(home: string) {
  if (process.platform !== 'darwin' || process.env.MYRMIVO_NO_BROWSER === '1') return
  const token = parseEnv(readFileSync(join(home, '.env'), 'utf8')).MYRMIVO_OWNER_TOKEN
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw Error('Missing local owner token')
  if (spawnSync('open', ['http://127.0.0.1:17891/#' + token], { stdio: 'ignore' }).status !== 0)
    throw Error('Could not open the chat in your browser.')
}

function runningServices(home: string, directory: string) {
  return compose(home, ['ps', '--services', '--status', 'running'], directory).stdout || ''
}

async function ready(home: string, directory: string, token?: string) {
  const origin = 'http://127.0.0.1:17891'
  for (let i = 0; i < 60; i++) {
    const backend = await health(token)
    if (backend === 'installation_mismatch')
      throw Error(
        'Myrmivo backend belongs to a different installation or version. Check port 17891.',
      )
    if (backend === 'connected') {
      try {
        const response = await fetch(origin, {
          signal: AbortSignal.timeout(1500),
          redirect: 'error',
        })
        if (response.ok) {
          const html = await response.text()
          const js = html.match(/<script[^>]+src="(\/[a-zA-Z0-9_./-]+\.js)"/)?.[1]
          const css = html.match(/<link[^>]+href="(\/[a-zA-Z0-9_./-]+\.css)"/)?.[1]
          if (!js) throw Error('Missing Web entry point')
          for (const asset of css ? [js, css] : [js]) {
            const file = await fetch(origin + asset, {
              signal: AbortSignal.timeout(2000),
              redirect: 'error',
            })
            if (!file.ok || !(await file.arrayBuffer()).byteLength)
              throw Error('Missing Web resource')
          }
          return
        }
      } catch {
        /* Web may still be starting. */
      }
    }
    await delay(250)
  }
  throw await readinessError(runningServices(home, directory))
}

export async function managedStart(...args: Parameters<typeof start>) {
  return updateLock(() => start(...args))
}

async function updateLock<T>(operation: () => Promise<T>) {
  const { home } = installation()
  const fd = openSync(
    join(home, 'run/update.lock'),
    constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
    0o600,
  )
  try {
    if (!native.tryLock(fd)) throw Error('Another Myrmivo update is running')
    return await operation()
  } finally {
    closeSync(fd)
  }
}

async function start(
  release: ReturnType<typeof stage>,
  install: () => void,
  connect?: () => Promise<void>,
  reconnect = false,
) {
  const { home } = installation()
  checkDocker()
  const status = await control('status', undefined, release.previous)
  const running = status.state !== 'unreachable'
  if (!running || !('codex' in status && status.codex)) await checkMcpPort()
  const upgrade = release.previous && release.previous !== release.version
  const manifest = readFileSync(join(release.target, 'compose.yaml'), 'utf8')
  const { config: settings } = compose(home, ['config', '--quiet'], release.target)
  const dev = manifest.match(/image: (myrmivo-dev:local)\s/)

  const store = storage(home)
  const prior = dev ? undefined : store.read()
  const mode = process.env.MYRMIVO_IMAGES ?? 'auto'
  const base = dev ? undefined : bundled(manifest)
  let next = base && (await select(prior, base, mode))
  function prepare(pair: Images) {
    const dir = join(home, 'run/images')
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    let content = manifest
    for (const service of services)
      content = content.replace(image(service, base![service]), image(service, pair[service]))
    writeFileSync(join(dir, 'compose.yaml'), content, { mode: 0o600 })
    for (const service of services) {
      try {
        execFileSync('docker', ['image', 'inspect', image(service, pair[service])], {
          stdio: 'ignore',
        })
      } catch {
        compose(home, ['pull', service], dir)
      }
    }
    return dir
  }
  let directory = release.target
  if (dev) {
    if (!manifest.includes('    image: myrmivo-web-dev:local\n'))
      throw Error('Missing development Web image')
    const inspect = spawnSync('docker', ['image', 'inspect', dev[1], 'myrmivo-web-dev:local'], {
      encoding: 'utf8',
    })
    if (inspect.status !== 0) throw dockerError('Cannot inspect development images', inspect)
  } else if (next) {
    try {
      directory = prepare(next)
    } catch (error) {
      const fallback = prior?.current ?? base!
      if (mode !== 'auto' || same(next, fallback)) throw error
      console.error('Download failed. Keeping pinned Myrmivo images.')
      next = fallback
      directory = prepare(next)
    }
  }
  const live =
    running &&
    !upgrade &&
    !reconnect &&
    status.state === 'ready' &&
    'backend' in status &&
    status.backend !== 'installation_mismatch' &&
    (await health(settings.MYRMIVO_CONNECTOR_TOKEN)) === 'connected'
  if (!live && running) await control('stop', undefined, release.previous)
  async function up(dir: string) {
    try {
      compose(home, ['up', '-d', '--wait'], dir)
    } catch (error) {
      // --wait can fail before the host readiness probes start.
      let running: string
      try {
        running = runningServices(home, dir)
      } catch {
        throw error
      }
      const stopped = stoppedContainers(running)
      if (stopped && error instanceof Error) error.message += '\n' + stopped.message
      throw error
    }
    await ready(home, dir, settings.MYRMIVO_CONNECTOR_TOKEN)
  }
  async function apply() {
    release.activate()
    if (!live) install()
    try {
      await up(directory)
    } catch (error) {
      const fallback = prior?.current ?? base
      if (next && fallback && !same(next, fallback)) {
        console.error('Update failed. Restoring previous Myrmivo images.')
        directory = prepare(fallback)
        await up(directory)
        store.save({ ...prior, current: fallback, rejected: next })
        return
      } else {
        const { stdout: migration } = compose(home, ['logs', '--since', '1m', '--tail', '5', 'app'])
        if (migration && error instanceof Error) error.message += '\n' + migration
        throw error
      }
    }
    if (next && !same(next, prior?.current))
      store.save({
        current: next,
        previous: prior?.current,
        rejected: mode === 'rollback' ? prior?.current : undefined,
      })
  }
  if (live) await apply()
  else await exclusive(home, apply)
  if (live) {
    // The connector probes every three seconds. Let it observe a server
    // replacement before reporting success or restarting a healthy process.
    for (let i = 0; i < 24; i++) {
      const current = await control('status')
      if (current.state === 'ready' && 'backend' in current && current.backend === 'connected') {
        release.prune()
        openChat(home)
        return current
      }
      await delay(250)
    }
    throw Error('Connector did not reconnect after the image update')
  }
  // If an additional profile conflicts, restore service for existing profiles.
  let setupError: unknown
  try {
    await connect?.()
  } catch (error) {
    setupError = error
  }
  process.env.MYRMIVO_CONNECTOR_TOKEN = settings.MYRMIVO_CONNECTOR_TOKEN
  const result = await control('start', join(home, 'current/connector.mjs'))
  if (
    result.state !== 'ready' ||
    !('backend' in result) ||
    result.backend !== 'connected' ||
    result.version !== release.version
  )
    throw Error('Selected connector failed to connect')
  if (setupError) throw setupError
  release.prune()
  openChat(home)
  return result
}
