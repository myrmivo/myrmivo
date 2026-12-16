import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { connection } from '../../client/src/connector/server/connection.ts'

// Only invoked by compose.mjs on a fresh isolated database. No model calls.
export async function scenarios(owner, token) {
  const agent = connection(token)
  const [front, api, control, late, replacement] = Array.from({ length: 5 }, () => randomUUID())
  const register = (id, name, busy = false) => agent('session.register', id, { name, busy })
  const online = new Set()
  async function join(id, name, busy = false) {
    const row = await register(id, name, busy)
    online.add(id)
    return row.name
  }
  async function leave(id) {
    await agent('session.unregister', id)
    online.delete(id)
  }
  async function send(author, body, parent) {
    const data = { body, message_id: randomUUID(), reply_to_message_id: parent }
    return author ? agent('message.send', author, data) : owner('message.send', data)
  }
  const lookup = async (id) => (await owner('sync', {})).messages.find((m) => m.id === id)
  const journal_id = randomUUID()
  const poll = (id) => agent('sync', id, { journal_id })
  async function receive(id, message) {
    for (let i = 0; i < 80; i++) {
      const offer = await poll(id)
      if (!offer) {
        await delay(100)
        continue
      }
      assert.equal(offer.message_id, message)
      assert.equal(offer.binding_id, id)
      await agent('delivery.status', id, {
        delivery_id: offer.delivery_id,
        attempt: offer.attempt,
        state: 'delivered',
      })
      assert.equal(await poll(id), null)
      return
    }
    assert.fail('Timed out waiting for ' + message)
  }
  async function recipients(id, names) {
    const row = await lookup(id)
    assert.deepEqual(row.deliveries.map((d) => d.name).sort(), [...names].sort())
  }
  assert.deepEqual((await owner('sync', {})).agents, [])
  try {
    const f = await join(front, 'codex-web')
    const a = await join(api, 'claude-api')
    const c = await join(control, 'claude-docs')
    const l = await join(late, 'claude-away')
    await leave(late)
    const b = (await send(null, '@' + f + ' coordinate a rename')).message_id
    await recipients(b, [f])
    await receive(front, b)
    const ask = (await send(front, '@' + a + ' rename?', b)).message_id
    await receive(api, ask)
    const answer = (await send(api, '@' + f + ' confirmed', ask)).message_id
    await receive(front, answer)
    assert.equal((await lookup(answer)).thread, b)
    const note = (await send(null, 'Keep compatibility', answer)).message_id
    await recipients(note, [f, a])
    await Promise.all([receive(front, note), receive(api, note)])
    assert.equal(await poll(control), null)
    console.log('B: owner task, nested reply and owner intervention passed')
    const group = (await send(front, '@team who owns pagination?')).message_id
    await recipients(group, [a, c])
    await Promise.all([receive(api, group), receive(control, group)])
    assert.equal(await poll(front), null)
    const response = (await send(api, '@' + f + ' next_cursor', group)).message_id
    await recipients(response, [f])
    await receive(front, response)
    const follow = (await send(null, 'Please clarify', response)).message_id
    await recipients(follow, [a, f])
    await Promise.all([receive(api, follow), receive(front, follow)])
    assert.equal(await poll(control), null)
    console.log('C: team snapshot, sender exclusion and no reply fan-out passed')
    const mixed = await send(front, '@team @' + a + ' @' + l + ' @claude-unknown check')
    assert.deepEqual(mixed.unknown_names, ['claude-unknown'])
    await recipients(mixed.message_id, [a, c, l])
    await Promise.all([receive(api, mixed.message_id), receive(control, mixed.message_id)])
    const offline = (await lookup(mixed.message_id)).deliveries.find((d) => d.name === l)
    assert.equal(offline.state, 'pending')
    const other = await join(replacement, l)
    assert.notEqual(other, l)
    assert.equal(await poll(replacement), null)
    assert.equal(await join(late, l, true), l)
    assert.equal(await poll(late), null)
    await agent('session.presence', late, { busy: false })
    await receive(late, mixed.message_id)
    await leave(front)
    const back = (await send(late, '@' + f + ' reply', mixed.message_id)).message_id
    await recipients(back, [f])
    assert.equal(await join(front, f), f)
    await receive(front, back)
    const missing = await send(null, '@claude-unknown pending?', back)
    assert.equal(missing.no_recipients, true)
    await recipients(missing.message_id, [])
    const newcomer = randomUUID()
    await join(newcomer, 'claude-unknown')
    for (const id of online) assert.equal(await poll(id), null)
    await recipients(missing.message_id, [])
    console.log(
      'D: original session, busy, offline author, replacement and late registration passed',
    )
  } finally {
    await Promise.allSettled([...online].map(leave))
  }
}
