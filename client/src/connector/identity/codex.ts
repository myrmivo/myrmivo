import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

export type Metadata = {
  threadId: string
  callId: string
  'x-codex-turn-metadata': { thread_id: string; turn_id: string }
}
export type Event = {
  threadId: string
  turnId: string
  item: {
    id: string
    type: string
    server: string
    tool: string
    status: string
    arguments: unknown
    result?: { content?: { type: string; text: string }[] }
  }
}
type Pending = {
  thread: string
  turn: string
  call: string
  tool: string
  args: unknown
  expires: number
}

// The event must come from the trusted app-server subscription. Tool
// arguments never select the sender. Release a queued command only once.
export class Proofs {
  private pending = new Map<string, Pending>()
  begin(meta: Metadata, tool: string, args: unknown, now = Date.now()) {
    const turn = meta?.['x-codex-turn-metadata']
    if (!turn?.turn_id || !meta.threadId || !meta.callId || turn.thread_id !== meta.threadId)
      throw Error('Inconsistent Codex metadata')
    for (const [id, p] of this.pending) if (p.expires <= now) this.pending.delete(id)
    if (this.pending.size >= 256) throw Error('Too many pending calls')
    const nonce = randomUUID()
    this.pending.set(nonce, {
      thread: meta.threadId,
      turn: turn.turn_id,
      call: meta.callId,
      tool,
      args: structuredClone(args),
      expires: now + 30000,
    })
    return nonce
  }
  consume(event: Event, now = Date.now()) {
    const item = event.item
    const first = item.result?.content?.[0]
    if (first?.type !== 'text') return
    const p = this.pending.get(first.text)
    if (!p) return
    this.pending.delete(first.text)
    if (
      now >= p.expires ||
      item.type !== 'mcpToolCall' ||
      item.status !== 'completed' ||
      item.server !== 'myrmivo' ||
      item.id !== p.call ||
      event.threadId !== p.thread ||
      event.turnId !== p.turn ||
      item.tool !== p.tool ||
      !isDeepStrictEqual(item.arguments, p.args)
    )
      return
    return p
  }
}
