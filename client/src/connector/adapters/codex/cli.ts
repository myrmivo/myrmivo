import { desktop } from './desktop.js'
import { directoryEntry } from '../../identity/name.js'
import { pollSessions } from '../../delivery/poll.js'
import { terminals, matchTerminals } from './terminal.js'
import { profiles } from '../../../ipc/profiles.js'
import pkg from '../../../../package.json' with { type: 'json' }
import { loadedThreads } from './loaded.js'
import { mcpConfig, ownedSection } from '../../../ipc/config.js'
import WebSocket from 'ws'
import { once } from 'node:events'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, lstatSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
import { canWake, queueEmpty, startTurn } from './wake.js'
import { connection, lifecycle } from '../../server/connection.js'
import { endpoint } from '../../mcp/server.js'
import { dispatch } from '../../delivery/dispatch.js'
import type { Journal } from '../../journal/index.js'

export async function testCLI(home: string, journal: Journal, token: string) {
  const native = profiles(home)
  const profile = native?.codex || join(home, 'codex')
  mkdirSync(profile, { recursive: true, mode: 0o700 })
  if (!lstatSync(profile).isDirectory()) throw Error('Invalid test profile')
  const shared = !!native?.codex || process.env.MYRMIVO_TEST_CODEX_DAEMON === '1'
  const configuredSocket = shared
    ? join(profile, 'app-server-control/app-server-control.sock')
    : join(home, 'run/codex.sock')
  const api = connection(token)
  const sessions = lifecycle(api)
  const supportsBackground = new Set<string>()
  const descriptions = new Map<string, string>()
  const bindings = new Map<string, string>()
  const key = join(home, 'run/mcp-secret')
  try {
    writeFileSync(key, randomUUID(), { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
  const secret = readFileSync(key, 'utf8')
  let app: ReturnType<typeof desktop> | undefined
  const mcp = endpoint(secret, (id) => bindings.get(id) ?? (app?.has(id) ? id : undefined), api)
  const port = Number(process.env.MYRMIVO_TEST_MCP_PORT || 17892)
  const config = mcpConfig(secret, port)
  const path = join(profile, 'config.toml')
  if (!native?.codex && !lstatSync(path, { throwIfNoEntry: false }))
    writeFileSync(path, config, { flag: 'wx', mode: 0o600 })
  if (!lstatSync(path).isFile() || ownedSection(readFileSync(path, 'utf8'), config) === null)
    throw Error('Existing Codex config differs')
  mcp.server.listen(port, '127.0.0.1')
  await once(mcp.server, 'listening')
  if (native?.codex && native.desktopSince && process.platform === 'darwin')
    app = desktop(
      profile,
      native.desktopSince,
      !!native.shareLabels,
      journal,
      api,
      mcp.complete,
      (id) => bindings.has(id),
    )
  let ws: WebSocket | undefined
  let stopped = false
  let sessionErrors = 0
  let connected = false
  const waiting = new Set<string>()
  const received = new Map<string, (text: string) => void>()
  let observed = 0
  let verified = 0
  let failed = 0
  const requests = new Map<
    string,
    { resolve: (value: any) => void; reject: (err: Error) => void }
  >()
  function rpc(method: string, params: object) {
    const id = randomUUID()
    return new Promise<any>((resolve, reject) => {
      const timeout = setTimeout(() => {
        requests.delete(id)
        reject(Error('App Server timeout'))
      }, 3000)
      requests.set(id, {
        resolve: (data) => {
          clearTimeout(timeout)
          resolve(data)
        },
        reject: (e) => {
          clearTimeout(timeout)
          reject(e)
        },
      })
      ws?.send(JSON.stringify({ id, method, params }))
    })
  }
  async function attach() {
    const uid = process.getuid?.()
    const entry = lstatSync(configuredSocket, { throwIfNoEntry: false })
    if (!entry || entry.uid !== uid) return
    const resolved = realpathSync(configuredSocket)
    if (resolved !== configuredSocket) {
      if (!entry.isSymbolicLink() || process.platform !== 'darwin') return
      const dir = '/private/tmp/codex-daemon-' + uid
      const digest = createHash('sha256').update(configuredSocket).digest('hex')
      if (resolved !== join(dir, digest)) return
      const parent = lstatSync(dir)
      if (!parent.isDirectory() || parent.uid !== uid || (parent.mode & 0o077) !== 0) return
    }
    const stat = lstatSync(resolved, { throwIfNoEntry: false })
    if (!stat?.isSocket() || stat.uid !== uid) return
    const stream = new WebSocket('ws+unix://' + resolved + ':/', { handshakeTimeout: 2000 })
    ws = stream
    stream.on('error', () => stream.terminate())
    stream.on('close', () => {
      if (ws !== stream) return
      connected = false
      descriptions.clear()
      for (const id of bindings.values()) sessions.remove(id)
      bindings.clear()
      supportsBackground.clear()
      waiting.clear()
      for (const request of requests.values()) request.reject(Error('Disconnected'))
      requests.clear()
    })
    stream.on('message', (raw) => {
      try {
        const msg = JSON.parse(raw.toString())
        if (
          msg.method === 'item/completed' &&
          msg.params.item.type === 'mcpToolCall' &&
          msg.params.item.server === 'myrmivo'
        ) {
          observed++
          void mcp
            .complete(msg.params)
            .then((ok) => {
              if (ok) verified++
            })
            .catch(() => {
              failed++
            })
        }
        if (msg.method === 'item/completed' && msg.params.item.type === 'userMessage') {
          for (const part of msg.params.item.content)
            if (part.type === 'text') received.get(msg.params.threadId)?.(part.text)
        }
        const entry = requests.get(msg.id)
        if (!entry || msg.method) return
        requests.delete(msg.id)
        if (msg.error)
          entry.reject(
            Error(
              String(msg.error.message).includes('no rollout found for thread id')
                ? 'Unmaterialized thread'
                : 'App Server rejected command',
            ),
          )
        else entry.resolve(msg.result)
      } catch {
        stream.terminate()
      }
    })
    await once(stream, 'open')
    await rpc('initialize', {
      clientInfo: { name: 'myrmivo', title: 'Myrmivo', version: pkg.version },
      capabilities: { experimentalApi: true },
    })
    stream.send(JSON.stringify({ method: 'initialized' }))
    connected = true
  }
  const read = async (threadId: string) =>
    (await rpc('thread/read', { threadId, includeTurns: false })).thread
  async function poll() {
    const wasConnected = connected
    if (!connected) {
      sessionErrors += await sessions.flush()
      if (stopped) return
      await attach()
    }
    if (!connected || stopped) return
    const page = (cursor: string | null) => rpc('thread/loaded/list', { cursor, limit: 100 })
    const loaded = await loadedThreads(page)
    // A daemon launched from a desktop terminal may label a TUI thread as
    // Desktop. Only consider IDs with the CLI's own per-thread marker.
    if (native?.codex)
      for (const id of loaded) {
        if (!/^[a-f0-9-]{36}$/.test(id)) {
          loaded.delete(id)
          continue
        }
        const marker = lstatSync(join(profile, 'tui-thread-reference-capabilities', id), {
          throwIfNoEntry: false,
        })
        if (
          !marker?.isFile() ||
          marker.uid !== process.getuid?.() ||
          marker.birthtimeMs < native.since
        )
          loaded.delete(id)
      }
    for (const id of waiting) if (!loaded.has(id)) waiting.delete(id)
    for (const [id, binding] of bindings)
      if (!loaded.has(id)) {
        descriptions.delete(id)
        bindings.delete(id)
        supportsBackground.delete(id)
        sessions.remove(binding)
      }
    if (wasConnected) sessionErrors += await sessions.flush()
    if (!connected || stopped) return
    const views = new Map()
    if (native?.codex)
      sessionErrors += await pollSessions(loaded, async (id) => {
        const t = await read(id)
        if (t?.id === id && !t.ephemeral && t.threadSource === 'user') views.set(id, t)
      })
    const foreground = views.size
      ? matchTerminals(
          Array.from(views.values(), (t) => ({
            id: t.id,
            cwd: t.cwd,
            created: t.createdAt * 1000,
          })),
          await terminals(configuredSocket),
        )
      : new Set<string>()
    sessionErrors += await pollSessions(loaded, async (id) => {
      const thread = native?.codex ? views.get(id) : await read(id).catch(() => null)
      if (!thread || thread.id !== id || !['idle', 'active'].includes(thread.status.type)) return
      const busy = thread.status.type !== 'idle'
      const existing = bindings.has(id)
      if (!existing) {
        // A metadata read alone does not subscribe this connection to tool events.
        // Only attach to a thread still loaded by this server.
        const live = await loadedThreads(page, id)
        if (!live.has(id) || stopped || !connected) return
        // A newly opened thread may have no persisted history yet.
        // Leave it unbound until subscription succeeds, and keep polling peers.
        const attached = await rpc('thread/resume', { threadId: id, excludeTurns: true }).catch(
          (error) => {
            if (connected && !thread.ephemeral && error.message === 'Unmaterialized thread')
              waiting.add(id)
            return null
          },
        )
        if (!attached || attached.thread.id !== id || stopped || !connected) return
        waiting.delete(id)
      }
      const entry = native?.codex
        ? directoryEntry('codex', thread.cwd, thread.name, native.shareLabels)
        : { name: 'codex-test-' + id.slice(-8), description: 'Isolated Codex CLI' }
      if (!existing || descriptions.get(id) !== entry.description) {
        const registered = await sessions.register(id, {
          ...entry,
          busy,
        })
        if (stopped || !connected) {
          sessions.remove(id)
          return
        }
        descriptions.set(id, entry.description)
        bindings.set(id, id)
        if (
          native?.codex &&
          (registered as { background_supported?: boolean })?.background_supported
        )
          supportsBackground.add(id)
      }
      if (existing || supportsBackground.has(id))
        await sessions.presence(
          id,
          {
            busy,
            ...(supportsBackground.has(id) ? { background: !foreground.has(id) } : {}),
          },
          () => {
            bindings.delete(id)
            descriptions.delete(id)
            supportsBackground.delete(id)
          },
        )
      if (busy || stopped || !connected) return
      if (!(await queueEmpty(rpc, id)) || stopped || !connected) return
      const offer = (await api('sync', id, { journal_id: journal.id })) as {
        binding_id: string
        attempt: number
        delivery_id: string
        message_id: string
        author: string
        body: string
        expires_at: string
      } | null
      if (!offer || offer.binding_id !== id) return
      const item = {
        session: id,
        binding: id,
        delivery: offer.delivery_id,
        attempt: offer.attempt,
        expires: Date.parse(offer.expires_at),
      }
      if (!(await canWake(rpc, id).catch(() => false))) return
      const outcome = await dispatch(
        journal,
        item,
        () => ({ ...item, online: connected && !stopped && bindings.get(id) === id, busy: false }),
        async () => {
          const marker = '[Myrmivo receipt ' + randomUUID() + ']'
          const message =
            marker +
            '\n' +
            '[Myrmivo #general ' +
            offer.message_id +
            ' from ' +
            (offer.author ? '@' + offer.author : 'owner') +
            ']\n' +
            offer.body
          const receipt = new Promise<boolean>((resolve) => {
            received.set(id, (text) => {
              if (text.startsWith(marker + '\n')) resolve(true)
            })
          })
          let timeout: NodeJS.Timeout | undefined
          try {
            await startTurn(rpc, id, offer.message_id, message)
            const consumed = await Promise.race([
              receipt,
              new Promise<boolean>((resolve) => {
                timeout = setTimeout(() => resolve(false), 5000)
              }),
            ])
            return consumed ? 'delivered' : 'accepted'
          } finally {
            clearTimeout(timeout)
            received.delete(id)
          }
        },
        async (delivery_id, binding, state) => {
          await api('delivery.status', binding, {
            delivery_id,
            attempt: item.attempt,
            state,
          })
        },
      )
      if (outcome === 'uncertain')
        await api('delivery.status', id, {
          delivery_id: item.delivery,
          attempt: item.attempt,
          state: 'uncertain',
        })
    })
  }
  let timer: NodeJS.Timeout
  async function tick() {
    try {
      await poll()
    } catch {
      if (!connected) ws?.terminate()
    }
    if (!stopped)
      timer = setTimeout(() => {
        running = tick()
      }, 1500)
  }
  let running = native?.desktopOnly ? Promise.resolve() : tick()
  return {
    status: () => ({
      connected,
      loaded: bindings.size,
      desktop: app?.status(),
      sessionErrors,
      waitingForFirstMessage: waiting.size,
      observed,
      verified,
      failed,
    }),
    stop: async () => {
      stopped = true
      clearTimeout(timer)
      mcp.server.close()
      const ids = [...bindings.values()]
      ws?.terminate()
      await Promise.all([running, app?.stop()])
      for (const id of ids) sessions.remove(id)
      await sessions.flush()
    },
  }
}
