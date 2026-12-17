const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
;(async () => {
  const b = await chromium.launch({ executablePath: process.argv[2] })
  const { connection } = await import('../../client/src/connector/server/connection.ts')
  const api = connection(process.env.MYRMIVO_CONNECTOR_TOKEN)
  const id = randomUUID(),
    name = 'claude-resolve-' + id.slice(0, 8),
    a = randomUUID()
  try {
    await api('session.register', id, { name, busy: true })
    await api('session.register', a, { name: 'codex-' + a })
    const send = async (parent = '') => {
      const mid = randomUUID()
      await api('message.send', a, {
        message_id: mid,
        body: '@' + name + ' ' + mid,
        reply_to_message_id: parent,
      })
      return mid
    }
    const root = await send()
    const reply = await send(root)
    await send(reply)
    await assert.rejects(api('thread.resolve', a, { message_id: root }))
    const p = await b.newPage({ viewport: { width: 360, height: 720 } })
    p.setDefaultTimeout(6000)
    await p.goto('http://127.0.0.1:17891/#' + process.env.MYRMIVO_OWNER_TOKEN)
    const open = () =>
      p
        .locator('article')
        .filter({ hasText: root })
        .locator('xpath=following-sibling::button[1]')
        .first()
        .click()
    await open()
    const thread = p.locator('.thread')
    const button = thread.getByRole('button', { name: 'Mark resolved', exact: true })
    assert.equal(await button.count(), 1)
    await button.click()
    await thread.getByText('Cancelled deliveries: 3').waitFor()
    const newer = await send(reply)
    await p.reload()
    await open()
    await thread.getByText('@' + name + ' ' + newer).waitFor()
    assert.equal(await thread.getByText(/· cancelled/).count(), 3)
    assert.equal(await thread.getByText(/· pending/).count(), 1)
    await api('session.unregister', id)
    await api('session.register', id, { name })
    let offer
    for (let tries = 0; tries < 40 && !offer; tries++) {
      offer = await api('sync', id)
      if (!offer) await new Promise((r) => setTimeout(r, 150))
    }
    assert.ok(offer)
    assert.equal(offer.message_id, newer)
    await api('delivery.status', id, { delivery_id: offer.delivery_id, state: 'delivered' })
    assert.equal(await api('sync', id), null)
    console.log('One owner action, nested cancellation, reload, reconnect and new reply passed')
  } finally {
    await b.close()
    await Promise.all([id, a].map((x) => api('session.unregister', x)))
  }
})().catch((err) => {
  console.error(err.message.replace(/[0-9a-f]{64}/g, '[hidden]'))
  process.exitCode = 1
})
