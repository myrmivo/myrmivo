import { randomUUID } from 'node:crypto'

class MissingBinding extends Error {}

export function connection(token: string) {
  if (!token || token.length < 32) throw Error('Missing connector capability')
  return async function call(type: string, binding: string, fields: Record<string, unknown> = {}) {
    const request_id = randomUUID()
    const response = await fetch('http://127.0.0.1:17891/client/v1', {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ v: 1, type, request_id, payload: { ...fields, binding_id: binding } }),
    })
    if (response.status === 404 && type.startsWith('session.')) throw new MissingBinding()
    if (!response.ok) throw Error('Connector request rejected: ' + response.status)
    const result = (await response.json()) as {
      v: number
      request_id: string
      type: string
      payload: unknown
    }
    if (result.v !== 1 || result.request_id !== request_id) throw Error('Mismatched reply')
    return result.payload
  }
}

// Drain before reattaching so a delayed unregister cannot undo a new registration.
export function lifecycle(api: ReturnType<typeof connection>) {
  const pending = new Map<string, number>()
  return {
    remove(id: string) {
      pending.set(id, Date.now() + 45000)
    },
    async flush() {
      const results = await Promise.allSettled(
        Array.from(pending, async ([id, until]) => {
          try {
            await api('session.unregister', id)
          } catch (error) {
            if (!(error instanceof MissingBinding) && Date.now() < until) throw error
          }
          pending.delete(id)
        }),
      )
      return results.filter((result) => result.status === 'rejected').length
    },
    async register(id: string, fields: Record<string, unknown>) {
      const result = await api('session.register', id, fields)
      pending.delete(id)
      return result
    },
    async presence(id: string, fields: Record<string, unknown>, forget: () => void) {
      try {
        await api('session.presence', id, fields)
      } catch (error) {
        if (error instanceof MissingBinding) forget()
        throw error
      }
    },
  }
}
