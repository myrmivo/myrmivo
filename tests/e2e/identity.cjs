// Disposable Compose project only. Relay the test port with the server's
// expected Host and Origin so an installed Myrmivo instance is never touched.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const http = require('node:http')
const assert = require('node:assert/strict')
const { randomUUID } = require('node:crypto')
const port = Number(process.env.TEST_PORT)
assert.ok(port > 0 && port !== 17891)
const host = '127.0.0.1:17891'
const proxy = http.createServer((req, res) => {
  const headers = { ...req.headers, host }
  if (headers.origin) headers.origin = 'http://' + host
  const remote = http.request(
    { hostname: '127.0.0.1', port, path: req.url, method: req.method, headers },
    (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    },
  )
  req.pipe(remote)
})
proxy.on('upgrade', (req, socket) => {
  const r = http.request({
    hostname: '127.0.0.1',
    port,
    path: req.url,
    headers: { ...req.headers, host, origin: 'http://' + host },
  })
  r.on('upgrade', (res, upstream, head) => {
    for (const [a, b] of [
      [socket, upstream],
      [upstream, socket],
    ]) {
      a.on('close', () => b.destroy())
      a.on('error', (e) => {
        if (!['EPIPE', 'ECONNRESET'].includes(e.code)) throw e
        b.destroy()
      })
    }
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        Object.entries(res.headers)
          .map(([k, v]) => k + ': ' + v)
          .join('\r\n') +
        '\r\n\r\n',
    )
    socket.write(head)
    socket.pipe(upstream)
    upstream.pipe(socket)
  })
  r.end()
})
;(async () => {
  proxy.listen(0, '127.0.0.1')
  await require('node:events').once(proxy, 'listening')
  const url = 'http://127.0.0.1:' + proxy.address().port
  const browser = await chromium.launch({ executablePath: process.argv[2] })
  try {
    const binding_id = randomUUID()
    const api = async (type, data = {}) => {
      const r = await fetch(url + '/client/v1', {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + process.env.MYRMIVO_CONNECTOR_TOKEN },
        body: JSON.stringify({
          type,
          v: 1,
          request_id: randomUUID(),
          payload: { binding_id, ...data },
        }),
      })
      assert.equal(r.status, 200)
      return (await r.json()).payload
    }
    const title = 'AgentChat · Выбор названия для запуска'
    const register = () =>
      api('session.register', {
        name: 'codex-shop-session',
        project: 'shop',
        description: 'Codex Desktop · shop',
        title,
      })
    await register()
    assert.equal((await api('list'))[0].needs_identity, true)
    assert.equal((await api('session.identity', { slug: 'naming' })).name, 'codex-shop-naming')
    assert.ok(!JSON.stringify(await api('list')).includes(title))
    const p = await browser.newPage()
    p.setDefaultTimeout(5000)
    await p.goto(url + '/#' + process.env.MYRMIVO_OWNER_TOKEN)
    const row = p.locator('.agentRow').filter({ hasText: title })
    await row.click()
    await p.getByRole('button', { name: 'Edit @codex-shop-naming' }).click()
    await p.getByLabel('Chat name').fill('Наш проект')
    await p.getByLabel('Address', { exact: true }).fill('@plan')
    await p.getByText('Save changes').click()
    await p.locator('.agentRow').filter({ hasText: 'Наш проект' }).waitFor()
    assert.equal((await register()).name, 'plan')
    assert.equal((await api('session.identity', { slug: 'oops' })).name, 'plan')
    await p.setViewportSize({ width: 390, height: 844 })
    await p.reload()
    await p.locator('header .mobile').click()
    await p.locator('.agentRow[title="@plan"]').click()
    await p.getByRole('button', { name: 'Edit @plan' }).click()
    await p.getByText('Use original name').click()
    await p.getByText('Save changes').click()
    await row.waitFor()
    console.log('Owner edit, agent override protection, title privacy, mobile reset OK')
  } finally {
    await browser.close()
    proxy.close()
  }
})().catch((err) => {
  console.error(err)
  process.exit(1)
})
