import { connection } from './server/connection.js'
import { testClaude } from './adapters/claude-code/index.js'
import { testCLI } from './adapters/codex/cli.js'
import { createServer } from 'node:http'
import { openSync, closeSync, unlinkSync, constants, lstatSync } from 'node:fs'
import { join } from 'node:path'
import native from 'fs-native-extensions'
import { installation } from '../ipc/home.js'
import { Journal } from './journal/index.js'
import pkg from '../../package.json' with { type: 'json' }

process.umask(0o077)
const { home, socketPath } = installation()
const lock = openSync(
  join(home, 'run', 'connector.lock'),
  constants.O_CREAT | constants.O_RDWR | constants.O_NOFOLLOW,
  0o600,
)
if (!native.tryLock(lock)) process.exit(0)
const stale = lstatSync(socketPath, { throwIfNoEntry: false })
if (stale) {
  if (!stale.isSocket()) throw Error('Unexpected file at IPC path')
  unlinkSync(socketPath)
}
const journal = new Journal(join(home, 'data', 'journal.db'))
journal.recover()
const api = process.env.MYRMIVO_CONNECTOR_TOKEN
  ? connection(process.env.MYRMIVO_CONNECTOR_TOKEN)
  : undefined
let reconciling: Promise<void> | undefined
const codex =
  process.env.MYRMIVO_TEST_CODEX === '1'
    ? await testCLI(home, journal, process.env.MYRMIVO_CONNECTOR_TOKEN ?? '')
    : undefined
const claude =
  process.env.MYRMIVO_TEST_CLAUDE === '1'
    ? testClaude(home, journal, process.env.MYRMIVO_CONNECTOR_TOKEN ?? '')
    : undefined
let state = 'starting'
let backend = 'connecting'
async function check() {
  const ready = await fetch('http://127.0.0.1:17891/ready', {
    signal: AbortSignal.timeout(1500),
  }).then(
    (r) => r.status === 204,
    () => false,
  )
  if (api && ready && !reconciling && state !== 'stopping') {
    reconciling = journal
      .reconcile((binding, key, state) => {
        const [delivery_id, attempt = '1'] = key.split(':')
        return api('delivery.status', binding, { delivery_id, attempt: Number(attempt), state })
      })
      .finally(() => {
        reconciling = undefined
      })
  }
  backend = ready ? 'connected' : 'reconnecting'
}
const timer = setInterval(check, 3000)
const server = createServer(async (req, res) => {
  if (req.headers.origin || req.headers.host !== 'localhost') return res.writeHead(403).end()
  if (req.url === '/agent' && req.method === 'POST' && claude && state === 'ready') {
    try {
      let raw = ''
      for await (const chunk of req) {
        raw += chunk
        if (raw.length > 65536) throw Error()
      }
      const result = await claude.command(req.socket, JSON.parse(raw))
      return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result))
    } catch {
      return res.writeHead(403).end()
    }
  }
  const stop = req.method === 'POST' && req.url === '/shutdown'
  if (!stop && !(req.method === 'GET' && req.url === '/status')) return res.writeHead(404).end()
  if (stop) shutdown()
  res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' })
  res.end(
    JSON.stringify({
      version: pkg.version,
      pid: process.pid,
      state,
      backend,
      home,
      agentsEnabled: !!codex || !!claude,
      claude: claude?.status(),
      codex: codex?.status(),
    }),
  )
})
function shutdown() {
  if (state === 'stopping') return
  state = 'stopping'
  clearInterval(timer)
  const timeout = setTimeout(() => server.closeAllConnections(), 10000)
  server.close(async () => {
    await Promise.allSettled([codex?.stop(), claude?.stop(), reconciling])
    clearTimeout(timeout)
    journal.close()
    closeSync(lock)
  })
}
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
server.listen(socketPath, async () => {
  await check()
  if (state === 'starting') state = 'ready'
})
