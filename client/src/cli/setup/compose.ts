import { health } from '../../connector/server/health.js'
import { checkMcpPort } from './port.js'
import { execFileSync, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import native from 'fs-native-extensions'
import { installation } from '../../ipc/home.js'
import { control } from '../../ipc/client.js'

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
  if (cmd[0] === 'pull' && cmd[1] === 'app') {
    pullApp(home, env, args, readFileSync(join(directory, 'compose.yaml'), 'utf8'))
    return config
  }
  const output = spawnSync('docker', args, {
    cwd: home,
    env,
    stdio: cmd[0] === 'logs' ? 'pipe' : ['ignore', 'ignore', 'inherit'],
    encoding: 'utf8',
    timeout: 120000,
  })
  if (cmd[0] === 'logs') {
    const diagnostic = (output.stdout + '\n' + output.stderr).match(
      /database migration failed(?: version=\d+)?(?: SQLSTATE=[A-Z0-9]{5})?(?: duplicate relation)?/,
    )
    if (diagnostic) throw Error(diagnostic[0])
  } else if (output.status !== 0) throw Error('Docker Compose failed during ' + cmd[0])
  return config
}

async function exclusive(home: string, operation: () => void) {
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
    operation()
  } finally {
    closeSync(fd)
  }
}

export async function managedStop() {
  const { home } = installation()
  if (!existsSync(join(home, 'current/compose.yaml'))) return
  const status = await control('status')
  if (status.state !== 'unreachable') await control('stop')
  await exclusive(home, () => {
    compose(home, ['stop'])
  })
}

function openChat(home: string) {
  if (process.platform !== 'darwin' || process.env.MYRMIVO_NO_BROWSER === '1') return
  const token = parseEnv(readFileSync(join(home, '.env'), 'utf8')).MYRMIVO_OWNER_TOKEN
  if (!token || !/^[0-9a-f]{64}$/.test(token)) throw Error('Missing local owner token')
  execFileSync('open', ['http://127.0.0.1:17891/#' + token])
}

export async function managedStart(
  release: ReturnType<typeof stage>,
  install: () => void,
  connect?: () => Promise<void>,
  reconnect = false,
) {
  const { home } = installation()
  execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' })
  const status = await control('status', undefined, release.previous)
  const running = status.state !== 'unreachable'
  if (!running || !('codex' in status && status.codex)) await checkMcpPort()
  const upgrade = release.previous && release.previous !== release.version
  const manifest = readFileSync(join(release.target, 'compose.yaml'), 'utf8')
  const settings = compose(home, ['config', '--quiet'], release.target)
  const dev = manifest.match(/image: (myrmivo-dev:[0-9.]+)\s/)
  if (dev) {
    execFileSync('docker', ['image', 'inspect', dev[1]], { stdio: 'ignore' })
  } else {
    compose(home, ['pull', 'app'], release.target)
  }
  if (
    running &&
    !upgrade &&
    !reconnect &&
    status.state === 'ready' &&
    'backend' in status &&
    status.backend === 'connected' &&
    (await health(settings.MYRMIVO_CONNECTOR_TOKEN)) === 'connected'
  ) {
    release.activate()
    release.prune()
    openChat(home)
    return status
  }
  if (running) await control('stop', undefined, release.previous)
  let config: Record<string, string | undefined> = {}
  await exclusive(home, () => {
    release.activate()
    install()
    try {
      config = compose(home, ['up', '-d', '--wait'])
    } catch (error) {
      compose(home, ['logs', '--since', '1m', '--tail', '5', 'app'])
      throw error
    }
  })
  for (let i = 0; i < 60; i++) {
    const backend = await health(config.MYRMIVO_CONNECTOR_TOKEN)
    if (backend === 'installation_mismatch')
      throw Error(
        'Myrmivo backend belongs to a different installation or version. Check port 17891.',
      )
    if (backend === 'connected') {
      // If an additional profile conflicts, restore service for existing profiles.
      let setupError: unknown
      try {
        await connect?.()
      } catch (error) {
        setupError = error
      }
      process.env.MYRMIVO_CONNECTOR_TOKEN = config.MYRMIVO_CONNECTOR_TOKEN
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
    await delay(250)
  }
  compose(home, ['logs', '--since', '1m', '--tail', '5', 'app'])
  throw Error('Backend failed to become ready')
}
