// Disposable backend only. Exercise the protocol with synthetic bindings.
import { connection } from '../../client/src/connector/server/connection.ts'
import { randomUUID } from 'node:crypto'
import assert from 'node:assert/strict'

export async function archiveScenario(token) {
  const api = connection(token)
  const sender = randomUUID(),
    target = randomUUID()
  const name = 'claude-test-' + target.slice(0, 8)
  const archive = (archived) => api('session.archive', target, { family: 'claude', archived })
  const send = (body) => api('message.send', sender, { message_id: randomUUID(), body })
  const state = async (receipt) =>
    (await api('status', sender, { message_id: receipt.message_id })).find((x) => x.name === name)
      ?.state
  const presence = async () => (await api('list', sender)).find((x) => x.name === name)?.status
  const register = () => api('session.register', target, { name, busy: true, desktop: true })
  try {
    await api('session.register', sender, { name: 'codex-test-' + sender.slice(0, 8) })
    await register()
    const tracked = await api('session.tracked', '', { family: 'claude' })
    assert.equal(tracked[target], false)
    const group = await send('@team group')
    const explicit = await send('@team @' + name + ' mixed')
    await api('session.unregister', target)
    assert.equal(await presence(), 'offline')
    assert.equal(await state(group), 'cancelled')
    assert.equal(await state(explicit), 'pending')
    const direct = await send('@' + name + ' offline')
    assert.equal(await state(direct), 'pending')
    await archive(true)
    assert.equal(await presence(), 'archived')
    for (const m of [direct, explicit]) assert.equal(await state(m), 'cancelled')
    const blocked = await send('@' + name + ' archived')
    assert.deepEqual(blocked.archived_names, [name])
    assert.equal(await state(blocked), 'archived')
    await assert.rejects(register(), /409/)
    await archive(false)
    assert.equal(await presence(), 'offline')
    await register()
    assert.equal(await state(direct), 'cancelled')
    assert.equal(await state(blocked), 'archived')
    console.log('Offline, explicit team mention, archive and restore passed')
  } finally {
    await Promise.allSettled([sender, target].map((id) => api('session.unregister', id)))
  }
}
