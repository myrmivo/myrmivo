import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, constants, existsSync, openSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import native from 'fs-native-extensions'
import { installation } from '../../ipc/home.js'
import { control } from '../../ipc/client.js'

function compose(home: string, cmd: string[]) {
  const file = join(home, '.env')
  if (!existsSync(file)) {
    const content = ['DB_PASSWORD', 'OWNER_TOKEN', 'CONNECTOR_TOKEN']
      .map((key) => 'MYRMIVO_' + key + '=' + randomBytes(32).toString('hex'))
      .join('\n')
    writeFileSync(file, content + '\n', { flag: 'wx', mode: 0o600 })
  }
  const config = parseEnv(readFileSync(file, 'utf8'))
  const project = 'myrmivo-' + createHash('sha256').update(home).digest('hex').slice(0, 16)
  execFileSync(
    'docker',
    [
      'compose',
      '--project-name',
      project,
      '--env-file',
      file,
      '-f',
      join(home, 'current/compose.yaml'),
      ...cmd,
    ],
    {
      cwd: home,
      env: { ...process.env, ...config },
      stdio: ['ignore', 'ignore', 'inherit'],
      timeout: 120000,
    },
  )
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

export async function managedStart(activate: () => void, install: () => void) {
  const { home } = installation()
  execFileSync('docker', ['compose', 'version'], { stdio: 'ignore' })
  const status = await control('status')
  if (status.state !== 'unreachable') return status
  let config: Record<string, string | undefined> = {}
  await exclusive(home, () => {
    activate()
    install()
    config = compose(home, ['up', '-d', '--wait'])
  })
  const origin = 'http://127.0.0.1:17891'
  for (let i = 0; i < 60; i++) {
    const ok = await fetch(origin + '/ready', {
      signal: AbortSignal.timeout(1000),
      redirect: 'error',
    }).then(
      (r) => r.status === 204,
      () => false,
    )
    if (ok) {
      process.env.MYRMIVO_CONNECTOR_TOKEN = config.MYRMIVO_CONNECTOR_TOKEN
      const result = await control('start', join(home, 'current/connector.mjs'))
      if (process.platform === 'darwin' && process.env.MYRMIVO_NO_BROWSER !== '1')
        execFileSync('open', [origin + '/#' + config.MYRMIVO_OWNER_TOKEN])
      return result
    }
    await delay(250)
  }
  throw Error('Backend failed to become ready')
}
