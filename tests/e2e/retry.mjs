import { connection } from '../../client/src/connector/server/connection.ts'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'

const call = connection(process.env.MYRMIVO_CONNECTOR_TOKEN)
const sender = randomUUID(),
  recipient = randomUUID(),
  journal_id = randomUUID()
const sync = () => call('sync', recipient, { journal_id })
const offer = async () => {
  for (let i = 0; i < 60; i++) {
    const data = await sync()
    if (data) return data
    await delay(250)
  }
  throw Error('Offer timeout')
}
const origin = 'http://127.0.0.1:17891'
async function retry(payload) {
  const response = await fetch(origin + '/api/v1', {
    method: 'POST',
    headers: {
      Origin: origin,
      Authorization: 'Bearer ' + process.env.MYRMIVO_OWNER_TOKEN,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ v: 1, type: 'delivery.retry', request_id: randomUUID(), payload }),
  })
  assert.ok(response.ok)
  return (await response.json()).payload.scheduled
}
try {
  await call('session.register', sender, { name: 'codex-' + sender })
  const { name } = await call('session.register', recipient, { name: 'claude-' + recipient })
  await call('message.send', sender, {
    message_id: randomUUID(),
    body: '@' + name + ' synthetic retry check',
  })
  const first = await offer()
  assert.equal(first.attempt, 1)
  assert.equal(await call('sync', recipient, { journal_id: randomUUID() }), null)
  assert.deepEqual(await sync(), first)
  const payload = { delivery_id: first.delivery_id, attempt: first.attempt }
  await call('delivery.status', recipient, { ...payload, state: 'uncertain' })
  assert.equal(await sync(), null)
  await assert.rejects(call('delivery.retry', recipient, payload), /400/)
  assert.deepEqual((await Promise.all([retry(payload), retry(payload)])).sort(), [false, true])
  const second = await offer()
  assert.equal(second.delivery_id, first.delivery_id)
  assert.equal(second.attempt, 2)
  await assert.rejects(
    call('delivery.status', recipient, { ...payload, state: 'delivered' }),
    /409/,
  )
  await call('delivery.status', recipient, { ...payload, attempt: 2, state: 'delivered' })
  assert.equal(await sync(), null)
  console.log(
    'Recovered lost offer, blocked agent retry, authorized one owner retry and rejected stale ACK',
  )
} finally {
  await Promise.allSettled([sender, recipient].map((id) => call('session.unregister', id)))
}
