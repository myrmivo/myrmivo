import { createHmac, randomUUID } from 'node:crypto'

// A public /ready response alone can belong to another installation on the same port.
export async function health(token?: string, origin = 'http://127.0.0.1:17891') {
  const nonce = randomUUID()
  try {
    const response = await fetch(origin + '/ready', {
      redirect: 'error',
      signal: AbortSignal.timeout(1500),
      headers: token ? { 'X-Myrmivo-Challenge': nonce } : {},
    })
    if (response.status !== 204) return 'reconnecting'
    if (token) {
      const expected = createHmac('sha256', token)
        .update('myrmivo-ready:' + nonce)
        .digest('hex')
      if (response.headers.get('X-Myrmivo-Proof') !== expected) return 'installation_mismatch'
    }
    return 'connected'
  } catch {
    return 'reconnecting'
  }
}
