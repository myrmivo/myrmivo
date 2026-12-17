import { address } from '../src/connector/identity/name.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
test('directory address uses only a project leaf and short task labels', () => {
  assert.equal(
    address('codex', '/Users/private-person/Shop-Web', 'Shop Web Auth API review'),
    'codex-shop-web-auth-api',
  )
  assert.equal(address('claude', undefined, 'Ревью заказов'), 'claude-revyu-zakazov')
  assert.equal(address('codex', '/Users/person/.private', 'session'), 'codex-session')
  for (const label of [
    'API token abc',
    'db.secret',
    'foo@company.com',
    'https://server',
    'phone 123456789',
    '/tmp/contract',
    'password',
    '12345678-aaaa-bbbb-cccc-aaaaaaaaaaaa',
  ])
    assert.equal(address('claude', undefined, label), 'claude-session')
})

import { directoryEntry } from '../src/connector/identity/name.ts'
test('private mode and older profiles never include folder or title', () => {
  for (const share of [false, undefined]) {
    assert.deepEqual(directoryEntry('codex', '/tmp/contract', 'orders', share), {
      name: 'codex-session',
      description: 'Codex CLI',
    })
  }
  assert.equal(
    directoryEntry('claude', '/tmp/shop', 'API review', true).name,
    'claude-shop-api-review',
  )
  for (const title of [
    'пароль для API',
    'access_token xyz',
    'sk-proj-ABC123',
    'user@example.com',
    'ghp_foo',
    'Bearer token',
    'apiKey=demo',
  ]) {
    assert.equal(directoryEntry('codex', '/tmp/shop', title, true).name, 'codex-shop-session')
  }
})
import { desktopEntry } from '../src/connector/identity/name.ts'
test('Full titles are owner metadata only and private names stay hidden', () => {
  const title = 'Myrmivo Local — реализация MVP 6.3'
  assert.deepEqual(desktopEntry('/tmp/myrmivo', title, true), {
    name: 'codex-myrmivo-realizatsiya-mvp',
    title,
    project: 'myrmivo',
    description: 'Codex Desktop · myrmivo',
  })
  assert.equal(desktopEntry('/tmp/myrmivo', 'API token xyz', true).title, undefined)
  assert.equal(desktopEntry('/tmp/myrmivo', 'Some title', false).title, undefined)
})
