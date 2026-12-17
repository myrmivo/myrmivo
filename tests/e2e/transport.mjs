import { connection } from '../../client/src/connector/server/connection.ts'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
const call = connection(process.env.MYRMIVO_CONNECTOR_TOKEN)
const [a, b, c] = Array.from({ length: 3 }, () => randomUUID())
const name = 'test-' + a.slice(0, 8)
const register = (id, prefix, description) =>
  call('session.register', id, { name: prefix + '-' + name, description })
const offer = async (id) => {
  for (let i = 0; i < 60; i++) {
    const data = await call('sync', id)
    if (data) return data
    await delay(250)
  }
  throw Error('Delivery timeout')
}
try {
  await assert.rejects(connection('x'.repeat(64))('list', a), /403/)
  const sender = await register(a, 'codex', 'Synthetic frontend')
  const recipient = await register(b, 'claude', 'Synthetic orders')
  await register(c, 'claude', 'Synthetic control')
  const agents = await call('list', a)
  assert.equal(agents.filter((x) => x.self).length, 1)
  assert.equal(agents.find((x) => x.self).client, 'codex')
  assert.equal(agents.find((x) => x.name === recipient.name).status, 'online')
  const id = randomUUID()
  const body = '@' + recipient.name + ' field? @unknown'
  const request = { message_id: id, body }
  const receipt = await call('message.send', a, request)
  assert.deepEqual(receipt.unknown_names, ['unknown'])
  assert.deepEqual(await call('message.send', a, request), receipt)
  const incoming = await offer(b)
  assert.equal(incoming.message_id, id)
  assert.equal(incoming.binding_id, b)
  const ack = { delivery_id: incoming.delivery_id, state: 'delivered' }
  await assert.rejects(call('delivery.status', c, ack), /409/)
  await call('delivery.status', b, ack)
  assert.equal((await call('status', a, { message_id: id }))[0].state, 'delivered')
  const reply = randomUUID()
  await call('message.send', b, {
    message_id: reply,
    body: '@' + sender.name + ' next_page',
    reply_to_message_id: id,
  })
  const returned = await offer(a)
  assert.equal(returned.message_id, reply)
  await call('delivery.status', a, { delivery_id: returned.delivery_id, state: 'delivered' })
  for (const id of [a, b, c]) assert.equal(await call('sync', id), null)
  console.log('Synthetic bindings: routed request, ack and thread reply passed')
} finally {
  await Promise.allSettled([a, b, c].map((id) => call('session.unregister', id)))
}
