import { request } from 'node:http'
import { installation } from './home.js'
import { setTimeout as delay } from 'node:timers/promises'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import pkg from '../../package.json' with { type: 'json' }

type Status = {
  version: string
  home: string
  pid: number
  state: string
  backend: string
  agentsEnabled: boolean
  codex?: { connected: boolean }
}
async function query(stop = false, expected = pkg.version) {
  const { home, socketPath } = installation()
  const result = await new Promise<Status | null>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        host: 'localhost',
        method: stop ? 'POST' : 'GET',
        path: stop ? '/shutdown' : '/status',
        signal: AbortSignal.timeout(1000),
      },
      (res) => {
        let text = ''
        res.setEncoding('utf8')
        res.on('data', (chunk) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => {
          try {
            resolve(JSON.parse(text))
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    req.on('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'ENOENT' || e.code === 'ECONNREFUSED') resolve(null)
      else reject(e)
    })
    req.end()
  })
  if (result && (result.home !== home || result.version !== expected))
    throw Error('Installation mismatch')
  return result
}
export async function control(
  command: string,
  executable = fileURLToPath(new URL('./connector.mjs', import.meta.url)),
  expected = pkg.version,
) {
  installation(command === 'start')
  const current = await query(false, expected)
  if (command === 'status') return current ?? { state: 'unreachable' }
  if (command === 'start' && !current) {
    const child = spawn(process.execPath, [executable], {
      detached: true,
      stdio: 'ignore',
      cwd: installation().home,
    })
    child.unref()
  }
  if (command === 'stop') {
    if (!current) throw Error('Connector unavailable')
    if (current.state !== 'stopping') await query(true, expected)
  }
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    await delay(250)
    const status = await query(false, expected)
    if (command === 'stop' && !status) return { state: 'stopped' }
    if (command === 'start' && status?.state === 'ready') return status
  }
  throw Error('Connector timeout')
}

export function agent(command: string, value?: string, parent?: string) {
  const { socketPath } = installation()
  return new Promise<unknown>((resolve, reject) => {
    const req = request(
      {
        socketPath,
        host: 'localhost',
        method: 'POST',
        path: '/agent',
        signal: AbortSignal.timeout(10000),
      },
      (res) => {
        let text = ''
        res.on('data', (chunk) => (text += chunk))
        res.on('error', reject)
        res.on('end', () => {
          if (res.statusCode !== 200) return reject(Error('Agent request rejected or unverified'))
          try {
            resolve(JSON.parse(text))
          } catch (e) {
            reject(e)
          }
        })
      },
    )
    req.on('error', reject)
    req.end(
      JSON.stringify({
        pid: process.pid,
        command,
        body: command === 'send' || command === 'set_identity' ? value : undefined,
        message_id: command === 'status' ? value : undefined,
        reply_to_message_id: parent,
      }),
    )
  })
}
