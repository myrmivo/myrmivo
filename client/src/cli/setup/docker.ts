import { spawnSync, type SpawnSyncReturns } from 'node:child_process'
import { createConnection } from 'node:net'

export function dockerError(message: string, result: SpawnSyncReturns<string>, env = process.env) {
  const code = (result.error as NodeJS.ErrnoException | undefined)?.code
  if (code === 'ENOENT')
    return Error(
      'Docker CLI not found in PATH. Install Docker or add docker to PATH, then run docker --version.',
    )
  let detail = (result.stderr || '').trim()
  for (const [key, value] of Object.entries(env))
    if (value && /token|password|secret|auth_config/i.test(key))
      detail = detail.replaceAll(value, '[redacted]')
  detail = detail
    .replace(/https?:\/\/\S+/gi, '[URL redacted]')
    .replace(/\b[a-f0-9]{64}\b/gi, '[redacted]')
    .replace(/((?:token|password|secret)["']?\s*[:=]\s*|bearer\s+).+/gi, '$1[redacted]')
  const status = result.status === null ? code || result.signal : 'exit code ' + result.status
  return Error(message + ' (' + status + ')' + (detail ? '\n' + detail : ''))
}

const options = { encoding: 'utf8' as const, timeout: 15000 }

export function checkDocker() {
  const compose = spawnSync('docker', ['compose', 'version'], options)
  if (compose.status !== 0)
    throw dockerError(
      'Docker Compose v2 is unavailable. Install the Compose plugin and run docker compose version.\n' +
        'With Homebrew, run brew install docker-compose and add the plugin directory to ~/.docker/config.json:\n' +
        'Apple Silicon: "cliPluginsExtraDirs": ["/opt/homebrew/lib/docker/cli-plugins"]\n' +
        'Intel: "cliPluginsExtraDirs": ["/usr/local/lib/docker/cli-plugins"]',
      compose,
    )
  const info = spawnSync('docker', ['info'], options)
  if (info.status !== 0)
    throw dockerError(
      'Cannot reach the Docker daemon. Start Docker Desktop or run colima start, then check docker info.',
      info,
    )
}

function hostReachable() {
  return new Promise<boolean>((resolve) => {
    const socket = createConnection(17891, '127.0.0.1')
    function finish(ok: boolean) {
      socket.destroy()
      resolve(ok)
    }
    socket.once('connect', () => finish(true))
    socket.once('error', () => finish(false))
    socket.setTimeout(1500, () => finish(false))
  })
}

export async function readinessError(running: string, reachable = hostReachable) {
  const services = running.trim().split(/\s+/)
  const missing = ['app', 'web', 'db'].filter((name) => !services.includes(name))
  if (missing.length)
    return Error(
      'Containers not running: ' +
        missing.join(', ') +
        '. Check docker ps -a and docker logs <container>.',
    )
  if (await reachable())
    return Error(
      'Backend or Web failed to become ready. Port 17891 accepts connections. Check the app and web container logs.',
    )
  const context =
    process.env.DOCKER_CONTEXT ||
    (process.env.DOCKER_HOST ?? spawnSync('docker', ['context', 'show'], options).stdout?.trim())
  const colima = /^(?:colima(?:-|$)|unix:.*\/\.colima\/)/.test(context || '')
  return Error(
    'Containers are running, but the host cannot reach 127.0.0.1:17891. Check Docker port forwarding.' +
      (colima ? ' Run colima restart and retry.' : ''),
  )
}
