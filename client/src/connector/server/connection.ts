import { randomUUID } from 'node:crypto'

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
