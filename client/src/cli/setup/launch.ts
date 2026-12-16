import { offerPermissions } from './permissions.js'
import { resumeTarget } from './resume.js'
import pkg from '../../../package.json' with { type: 'json' }
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { control } from '../../ipc/client.js'
import { installation } from '../../ipc/home.js'

export async function launch(client: 'claude' | 'codex', resume?: string) {
  if (process.platform !== 'darwin') throw Error('Agent preview requires macOS')
  const { home } = installation()
  const status = await control('status')
  if (status.state !== 'ready' || !('backend' in status) || status.backend !== 'connected')
    throw Error('Start Myrmivo first with npx ' + pkg.name)
  const cwd = join(home, 'work', client)
  mkdirSync(cwd, { recursive: true, mode: 0o700 })
  const env = {
    PATH: join(home, 'bin') + ':' + process.env.PATH,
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
  async function interactive(args: string[]) {
    const child = spawn(client, args, { cwd, env, stdio: 'inherit' })
    const [code] = await once(child, 'exit')
    process.exitCode = code ?? 1
  }
  if (client === 'claude') return interactive(['--strict-mcp-config'])
  const address = 'unix://' + join(home, 'run/codex.sock')
  const args = ['--remote', address, '--no-alt-screen']
  if (resume !== undefined) {
    args.unshift('resume')
    if (resume) args.push(resumeTarget(home, resume))
  } else {
    console.error(
      'New Codex chat. Send a first message to appear online. For a pending question use: npx ' +
        pkg.name +
        ' codex resume @name',
    )
  }
  if (status.codex?.connected) {
    if (resume === undefined)
      throw Error(
        'Codex is already running. Use the open window or run npx ' +
          pkg.name +
          ' codex resume @name',
      )
    console.error('Keep the original Codex terminal open while using this session.')
    return interactive(args)
  }
  await offerPermissions(home)
  const app = spawn(client, ['--no-daemon', 'app-server', '--listen', address], {
    cwd,
    env,
    stdio: ['ignore', 'ignore', 'inherit'],
  })
  await once(app, 'spawn')
  const done = once(app, 'exit')
  const stop = () => {
    if (app.exitCode === null && !app.signalCode) app.kill('SIGTERM')
  }
  process.on('SIGINT', stop)
  process.on('SIGTERM', stop)
  try {
    for (let i = 0; i < 40; i++) {
      await delay(350)
      if (app.exitCode !== null || app.signalCode) throw Error('Codex server stopped')
      const current = await control('status')
      if ('codex' in current && current.codex?.connected) return await interactive(args)
    }
    throw Error('Codex connection timed out')
  } finally {
    stop()
    await done
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
  }
}
