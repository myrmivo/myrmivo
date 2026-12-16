import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { parseEnv } from 'node:util'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const pointer = join(root, '.demo-home')
const dist = join(root, 'client/dist')
const command = process.argv[2]
const start = command === 'demo'
const node = process.execPath

async function run() {
  if (process.platform !== 'darwin') throw Error('The agent demo requires macOS')
  const saved = existsSync(pointer) ? readFileSync(pointer, 'utf8').trim() : undefined
  const home = saved || (start && (process.env.DEMO_HOME || mkdtempSync('/private/tmp/myr-demo-')))
  if (!home) throw Error('Run make demo first')
  if (process.env.DEMO_HOME && process.env.DEMO_HOME !== home)
    throw Error('A different demo profile is already selected in .demo-home')
  if (!/^\/private\/tmp\/myr[\w.-]+$/.test(home) || realpathSync(home) !== home)
    throw Error('Use an isolated demo directory in /private/tmp')
  function check(dir) {
    const stat = lstatSync(dir)
    if (!stat.isDirectory() || stat.uid !== process.getuid() || stat.mode & 0o022)
      throw Error('Unsafe demo directory: ' + dir)
  }
  check(home)
  if (lstatSync(home).mode & 0o077) throw Error('Demo home must be private')
  const bin = join(home, 'demo-bin')
  const env = {
    PATH: bin + ':' + process.env.PATH,
    HOME: home,
    MYRMIVO_HOME: home,
    CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    TERM: process.env.TERM,
    LANG: process.env.LANG,
    USER: process.env.USER,
    SHELL: process.env.SHELL,
    TMPDIR: process.env.TMPDIR,
  }
  const cli = (verb, extra = {}) =>
    JSON.parse(
      execFileSync(node, [join(dist, 'cli.mjs'), verb], {
        cwd: home,
        env: { ...env, ...extra },
        encoding: 'utf8',
      }),
    )
  if (start) {
    for (const dir of [
      bin,
      env.CODEX_HOME,
      env.CLAUDE_CONFIG_DIR,
      join(home, 'demo-api'),
      join(home, 'demo-web'),
    ]) {
      mkdirSync(dir, { recursive: true, mode: 0o700 })
      check(dir)
    }
    if (!saved) writeFileSync(pointer, home + '\n', { flag: 'wx', mode: 0o600 })
    const link = join(bin, 'myrmivo')
    if (!lstatSync(link, { throwIfNoEntry: false })) symlinkSync(join(dist, 'cli.mjs'), link)
    if (realpathSync(link) !== realpathSync(join(dist, 'cli.mjs')))
      throw Error('Unexpected demo executable')
    execFileSync(node, [join(dist, 'skills.mjs'), 'install'], {
      cwd: home,
      env: { ...env, MYRMIVO_TEST_SKILL: join(root, 'skills/myrmivo') },
      stdio: 'inherit',
    })
    const { MYRMIVO_CONNECTOR_TOKEN } = parseEnv(readFileSync(join(root, '.env'), 'utf8'))
    const status = cli('start', {
      MYRMIVO_CONNECTOR_TOKEN,
      MYRMIVO_TEST_CODEX: '1',
      MYRMIVO_TEST_CLAUDE: '1',
    })
    if (!status.codex || !status.claude || status.backend !== 'connected')
      throw Error('Check make demo-status')
    console.log('Demo ready. Open two terminals and run make demo-claude and make demo-codex.')
    return
  }
  const status = cli('status')
  if (command === 'demo-status') return console.log(status)
  if (command === 'demo-stop') {
    if (status.state !== 'unreachable') cli('stop')
    return
  }
  if (status.state !== 'ready' || status.backend !== 'connected') throw Error('Run make demo first')
  const cwd = join(home, command === 'demo-claude' ? 'demo-api' : 'demo-web')
  check(cwd)
  const opts = { env, cwd, stdio: 'inherit' }
  if (command === 'demo-claude')
    return execFileSync(
      'claude',
      ['--tools', 'Bash', '--strict-mcp-config', '--allowedTools', 'Bash(myrmivo:*)'],
      opts,
    )
  if (command === 'demo-login-codex') return execFileSync('codex', ['login'], opts)
  if (command !== 'demo-codex') throw Error('Unknown command')
  if (status.codex.connected) throw Error('A demo Codex server is already connected')
  const address = 'unix://' + join(home, 'run/codex.sock')
  const app = spawn('codex', ['--no-daemon', 'app-server', '--listen', address], {
    env,
    cwd,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  const done = once(app, 'exit')
  await once(app, 'spawn')
  const interrupt = () => {
    app.kill('SIGTERM')
  }
  process.on('SIGINT', interrupt)
  process.on('SIGTERM', interrupt)
  try {
    for (let i = 0; i < 40; i++) {
      await delay(350)
      if (app.exitCode !== null || app.signalCode) throw Error('Demo server stopped')
      if (cli('status').codex.connected) {
        const tui = spawn('codex', ['--remote', address, '--no-alt-screen'], opts)
        const [code] = await once(tui, 'exit')
        process.exitCode = code ?? 1
        return
      }
    }
    throw Error('Demo server connection timed out')
  } finally {
    if (app.exitCode === null && !app.signalCode) app.kill('SIGTERM')
    await done
  }
}
run().catch((error) => {
  console.error(error.message)
  process.exitCode = 1
})
