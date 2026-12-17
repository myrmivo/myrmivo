#!/usr/bin/env node
import { homedir } from 'node:os'
import { join } from 'node:path'
import { codexPermissions } from './setup/permissions.js'
import { installation } from '../ipc/home.js'
import { connectProfiles, removeProfiles } from './setup/profiles.js'
import { profiles } from '../ipc/profiles.js'
import { launch } from './setup/launch.js'
import { managedStart, managedStop } from './setup/compose.js'
import { integrations } from './setup/integrations.js'
import { control, agent } from '../ipc/client.js'
import { stage, detach } from './setup/versions.js'
import { parseArgs } from 'node:util'
import pkg from '../../package.json' with { type: 'json' }

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    help: { type: 'boolean', short: 'h' },
    version: { type: 'boolean', short: 'v' },
    json: { type: 'boolean' },
    'reply-to': { type: 'string' },
  },
})
async function run() {
  if (values.version) return pkg.version
  if (values.help)
    return (
      'Usage: ' +
      pkg.name +
      ' [--help | --version | start | connect | codex [resume [@name|UUID] | allow-myrmivo | revoke-myrmivo] | claude | status | stop | uninstall | list | whoami | set_identity SLUG | send TEXT [--reply-to ID] | status ID] [--json]'
    )
  const command = positionals.join(' ')
  const ref = (pkg as { myrmivo?: { ref?: string } }).myrmivo?.ref
  const releaseBuild = !!ref?.match(/^[0-9a-f]{40}$/)
  if (releaseBuild) {
    process.env.MYRMIVO_HOME ||= join(homedir(), '.' + pkg.name)
    const active = profiles(process.env.MYRMIVO_HOME)
    if ((active?.codex && positionals[0] === 'codex') || (active?.claude && command === 'claude'))
      throw Error('Profile connected. Open ' + positionals[0] + ' directly in your project.')
    if (command === 'codex allow-myrmivo' || command === 'codex revoke-myrmivo')
      return codexPermissions(installation().home, command === 'codex allow-myrmivo')
    if (command === 'codex' || command === 'claude') return launch(command)
    if (positionals[0] === 'codex' && positionals[1] === 'resume' && positionals.length <= 3)
      return launch('codex', positionals[2] ?? '')
    if (process.platform === 'darwin') {
      process.env.MYRMIVO_TEST_CLAUDE = '1'
      process.env.MYRMIVO_TEST_CODEX = '1'
    }
  }
  if (
    command === 'list' ||
    command === 'whoami' ||
    (positionals.length === 2 && ['send', 'status', 'set_identity'].includes(positionals[0]))
  )
    return agent(positionals[0], positionals[1], values['reply-to'])
  const managed = releaseBuild || process.env.MYRMIVO_TEST_COMPOSE === '1'
  if (managed && command === 'stop') {
    await managedStop()
    return { state: 'stopped' }
  }
  if (!command || (managed && command === 'start') || (releaseBuild && command === 'connect')) {
    const release = stage()
    if (managed)
      return managedStart(
        release,
        () => integrations('install'),
        releaseBuild && process.platform === 'darwin'
          ? () => connectProfiles(installation().home, command === 'connect')
          : undefined,
        command === 'connect',
      )
    release.activate()
    integrations('install')
    return control('start', process.env.MYRMIVO_HOME + '/current/connector.mjs')
  }
  if (command === 'uninstall') {
    if (managed) await managedStop()
    const status = await control('status')
    if (status.state !== 'unreachable') await control('stop')
    removeProfiles(installation().home)
    integrations('remove')
    detach()
    return { state: 'detached' }
  }
  if (['start', 'status', 'stop'].includes(command)) return control(command)
  throw Error('Run ' + pkg.name + ' --help')
}
try {
  const result = await run()
  if (result !== undefined)
    console.log(typeof result === 'string' && !values.json ? result : JSON.stringify(result))
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
}
