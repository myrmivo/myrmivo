import { loadedThreads } from './loaded.ts'

type Rpc = (method: string, params: object) => Promise<any>

export async function queueEmpty(rpc: Rpc, threadId: string) {
  const queue = await rpc('thread/queue/list', { threadId, limit: 1 })
  return Array.isArray(queue.data) && queue.data.length === 0 && !queue.nextCursor
}

// Do not overtake input queued by the user or a previous connector.
export async function canWake(rpc: Rpc, threadId: string) {
  const live = await loadedThreads(
    (cursor) => rpc('thread/loaded/list', { cursor, limit: 100 }),
    threadId,
  )
  if (!live.has(threadId)) return false
  if (!(await queueEmpty(rpc, threadId))) return false
  const { thread } = await rpc('thread/read', { threadId, includeTurns: false })
  return thread.id === threadId && thread.status.type === 'idle'
}

export async function startTurn(rpc: Rpc, threadId: string, messageId: string, text: string) {
  const result = await rpc('turn/start', {
    threadId,
    clientUserMessageId: messageId,
    input: [{ type: 'text', text, text_elements: [] }],
  })
  if (!result?.turn?.id || !['inProgress', 'completed'].includes(result.turn.status))
    throw Error('Unconfirmed Codex turn')
}
