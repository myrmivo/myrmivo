// Exercise the built UI against a synthetic owner snapshot.
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright')
const assert = require('node:assert/strict')
const path = require('node:path')
const messages = []
function add(author, body, thread = null) {
  const id = String(messages.length + 1)
  messages.push({ id, thread, author, body, created: new Date(), unknown: [], deliveries: [] })
  return id
}
const first = add('You', '@plan, email a@plan.test\n@team')
add('plan', 'Earlier answer', first)
add('plan', 'Started by plan')
add('You', '@plan mention only')
add('plan', '@team Latest answer', first)
for (let i = 0; i < 30; i++) add('You', 'Later message ' + i, first)
const agents = ['plan', 'empty'].map((name) => ({ name, online: true, description: 'CLI · demo' }))
;(async () => {
  const browser = await chromium.launch({ executablePath: process.argv[2] })
  try {
    for (const width of [1280, 390]) {
      const p = await browser.newPage({
        viewport: { width, height: 800 },
        colorScheme: width === 390 ? 'dark' : 'light',
      })
      p.setDefaultTimeout(4000)
      await p.route('http://localhost/**', (route) => {
        const file = new URL(route.request().url()).pathname
        if (file === '/api/v1') return route.fulfill({ json: { payload: { messages, agents } } })
        return route.fulfill({
          path: path.join(__dirname, '../../web/dist', file === '/' ? 'index.html' : file),
        })
      })
      await p.routeWebSocket('ws://localhost/events', (ws) => ws.onMessage(() => ws.send('sync')))
      await p.goto('http://localhost/#test')
      const tags = p.locator('.feed .mention')
      await tags.first().waitFor()
      assert.deepEqual(await tags.allTextContents(), ['@plan', '@team', '@plan'])
      assert.equal(await p.locator('article p').first().textContent(), messages[0].body)
      async function view(name) {
        if (width === 390) await p.locator('header .mobile').click()
        await p.locator('.agentRow[title="@' + name + '"]').click()
        await p.getByText('View threads').click()
      }
      await view('plan')
      assert.equal(await p.locator('.result').count(), 2)
      const result = p.locator('.result').first()
      assert.match(await result.innerText(), /Latest answer/)
      await result.locator('summary').click()
      await result.getByText('Earlier answer').click()
      const answer = p.locator('.thread .active').first()
      await answer.waitFor()
      await p.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      )
      assert.equal(await answer.locator('p').textContent(), 'Earlier answer')
      const box = await answer.boundingBox()
      assert.ok(box.y >= 0 && box.y + box.height < 800)
      await p.getByLabel('Close thread').click()
      await view('empty')
      await p.getByText(/hasn’t started/).waitFor()
      await p.getByText('← #general').click()
      await p.locator('h1').getByText('#general').waitFor()
      const group = p.locator('.group')
      if (width === 390) await p.locator('header .mobile').click()
      for (const expanded of ['false', 'true']) {
        await group.click()
        await p.reload()
        if (width === 390) await p.locator('header .mobile').click()
        assert.equal(await group.getAttribute('aria-expanded'), expanded)
        if (expanded === 'false') {
          const search = p.getByLabel('Search all agents')
          await search.fill('plan')
          await p.locator('.agentRow').waitFor()
          await search.clear()
          assert.equal(await group.getAttribute('aria-expanded'), 'false')
        }
      }
      await p.close()
    }
  } finally {
    await browser.close()
  }
})()
