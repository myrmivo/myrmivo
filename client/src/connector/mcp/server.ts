import pkg from '../../../package.json' with { type: 'json' }
import { createServer } from 'node:http'
import { timingSafeEqual, randomUUID } from 'node:crypto'
import { Proofs, type Event, type Metadata } from '../identity/codex.ts'

const text = { type: 'string', minLength: 1 }
const schema = (properties: Record<string, object>, required: string[] = []) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const tools = [
  {
    name: 'set_identity',
    description:
      'On first Myrmivo interaction, if self.needs_identity is true, choose your own task suffix once. Use one or two short non-sensitive English words, e.g. web-ui. Omit project and client. Check whoami after verification.',
    inputSchema: schema(
      { slug: { type: 'string', pattern: '^[a-z][a-z0-9]{0,19}(-[a-z][a-z0-9]{0,19})?$' } },
      ['slug'],
    ),
  },
  {
    name: 'list',
    description:
      'Read the team directory. If self.needs_identity is true, call set_identity once for your task.',
    inputSchema: schema({}),
  },
  {
    name: 'whoami',
    description:
      'Read your own address. If needs_identity is true, call set_identity once for your task.',
    inputSchema: schema({}),
  },
  {
    name: 'send',
    description: 'Send a message to #general, mentioning @name. Check status after verification.',
    inputSchema: schema({ body: text, reply_to_message_id: text }, ['body']),
  },
  {
    name: 'status',
    description:
      'Check each recipient after sending. Stop on loop_blocked. Never retry automatically.',
    inputSchema: schema({ message_id: text }, ['message_id']),
  },
]
type Backend = (type: string, binding: string, fields?: Record<string, unknown>) => Promise<unknown>
type Call = { name: string; _meta: Metadata; arguments: Record<string, unknown> }

export function endpoint(
  secret: string,
  lookup: (thread: string) => string | undefined,
  backend: Backend,
) {
  if (secret.length < 32) throw Error('Missing MCP capability')
  const proofs = new Proofs()
  const pending = new Map<string, { id: string; binding: string; expires: number }>()
  const diagnostics = { metadataRejected: 0, unbound: 0, backendRejected: 0, backendFailed: 0 }
  async function invoke(p: Call) {
    const thread = p._meta?.threadId
    const binding = lookup(thread)
    if (!thread || p._meta?.['x-codex-turn-metadata']?.thread_id !== thread) {
      diagnostics.metadataRejected++
      throw Error()
    }
    if (!binding) {
      diagnostics.unbound++
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: 'This Codex chat is not connected. Check Myrmivo status. Wait for automatic registration and check that this client is connected.',
          },
        ],
      }
    }
    const args = p.arguments ?? {}
    const tool = tools.find((t) => t.name === p.name)
    if (
      !tool ||
      Object.keys(args).some((k) => !Object.hasOwn(tool.inputSchema.properties, k)) ||
      tool.inputSchema.required.some((k) => !args[k]) ||
      Object.values(args).some((x) => typeof x !== 'string')
    )
      throw Error()
    if (
      p.name === 'set_identity' &&
      !/^[a-z][a-z0-9]{0,19}(-[a-z][a-z0-9]{0,19})?$/.test(String(args.slug))
    )
      throw Error()
    if (p.name === 'send' || p.name === 'set_identity') {
      for (const [key, value] of pending) if (value.expires <= Date.now()) pending.delete(key)
      const nonce = proofs.begin(p._meta, p.name, args)
      const id = randomUUID()
      pending.set(nonce, { id, binding, expires: Date.now() + 30000 })
      return {
        content: [
          { type: 'text', text: nonce },
          {
            type: 'text',
            text: JSON.stringify({
              message_id: p.name === 'send' ? id : undefined,
              state: 'verifying',
            }),
          },
        ],
      }
    }
    let result
    try {
      result = await backend(p.name === 'whoami' ? 'list' : p.name, binding, args)
    } catch (error) {
      const rejected = error instanceof Error && error.message === 'Connector request rejected: 403'
      if (rejected) diagnostics.backendRejected++
      else diagnostics.backendFailed++
      return {
        isError: true,
        content: [
          {
            type: 'text',
            text: rejected
              ? 'Myrmivo backend rejected the connector or session (403). Check that the backend and connector use the same installation.'
              : 'Myrmivo backend request failed. Check the connector status.',
          },
        ],
      }
    }
    const output =
      p.name === 'whoami' ? (result as { self: boolean }[]).find((x) => x.self) : result
    return { content: [{ type: 'text', text: JSON.stringify(output) }] }
  }
  // Invoked by the CLI subscription or verified Desktop rollout reader.
  async function complete(event: Event) {
    const proof = proofs.consume(event)
    if (!proof) return false
    const nonce = event.item.result!.content![0].text
    const command = pending.get(nonce)
    pending.delete(nonce)
    if (!command || lookup(proof.thread) !== command.binding) return false
    if (event.item.tool === 'set_identity') {
      await backend('session.identity', command.binding, proof.args as Record<string, unknown>)
      return true
    }
    await backend('message.send', command.binding, {
      ...(proof.args as object),
      message_id: command.id,
    })
    return true
  }
  const server = createServer(async (req, res) => {
    const address = server.address()
    if (
      !address ||
      typeof address === 'string' ||
      req.headers.host !== '127.0.0.1:' + address.port ||
      req.headers.origin ||
      req.url !== '/mcp'
    ) {
      res.writeHead(403).end()
      return
    }
    const auth = Buffer.from(req.headers.authorization ?? '')
    const expected = Buffer.from('Bearer ' + secret)
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) {
      res.writeHead(403).end()
      return
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { Allow: 'POST' }).end()
      return
    }
    let id: unknown = null
    try {
      let raw = ''
      req.setEncoding('utf8')
      for await (const part of req) {
        raw += part
        if (raw.length > 65536) throw Error()
      }
      const rpc = JSON.parse(raw)
      if (rpc.jsonrpc !== '2.0') throw Error()
      if (rpc.id === undefined) {
        res.writeHead(202).end()
        return
      }
      id = rpc.id
      let result: unknown
      switch (rpc.method) {
        case 'initialize':
          result = {
            protocolVersion: '2025-06-18',
            capabilities: { tools: {} },
            serverInfo: { name: 'myrmivo', version: pkg.version },
          }
          break
        case 'tools/list':
          result = { tools }
          break
        case 'tools/call':
          result = await invoke(rpc.params)
          break
        case 'ping':
          result = {}
          break
        default:
          throw Error()
      }
      res
        .writeHead(200, { 'Content-Type': 'application/json' })
        .end(JSON.stringify({ jsonrpc: '2.0', id, result }))
    } catch {
      res.writeHead(200, { 'Content-Type': 'application/json' }).end(
        JSON.stringify({
          jsonrpc: '2.0',
          id,
          error: { code: -32602, message: 'Unverified or invalid request' },
        }),
      )
    }
  })
  return { server, complete, diagnostics: () => ({ ...diagnostics }) }
}
