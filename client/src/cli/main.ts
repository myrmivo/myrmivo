#!/usr/bin/env node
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
    return 'Usage: myrmivo [--help | --version | start | status | stop | uninstall | list | whoami | send TEXT [--reply-to ID] | status ID] [--json]'
  const command = positionals.join(' ')
  if (
    command === 'list' ||
    command === 'whoami' ||
    (positionals.length === 2 && ['send', 'status'].includes(positionals[0]))
  )
    return agent(positionals[0], positionals[1], values['reply-to'])
  const managed = process.env.MYRMIVO_TEST_COMPOSE === '1'
  if (managed && command === 'stop') {
    await managedStop()
    return { state: 'stopped' }
  }
  if (!command || (managed && command === 'start')) {
    const release = stage()
    if (managed) return managedStart(release, () => integrations('install'))
    release.activate()
    integrations('install')
    return control('start', process.env.MYRMIVO_HOME + '/current/connector.mjs')
  }
  if (command === 'uninstall') {
    if (managed) await managedStop()
    const status = await control('status')
    if (status.state !== 'unreachable') await control('stop')
    integrations('remove')
    detach()
    return { state: 'detached' }
  }
  if (['start', 'status', 'stop'].includes(command)) return control(command)
  throw Error('Run myrmivo --help')
}
try {
  const result = await run()
  console.log(typeof result === 'string' && !values.json ? result : JSON.stringify(result))
} catch (e) {
  console.error((e as Error).message)
  process.exitCode = 1
}
