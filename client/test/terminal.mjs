import test from 'node:test'
import assert from 'node:assert/strict'
import { matchTerminals } from '../src/connector/adapters/codex/terminal.ts'
const chat = { id: 'a', cwd: '/project', created: 2000 }
const terminal = { cwd: '/project', start: 1000 }
test('a process in another folder or an earlier chat cannot mark a terminal connected', () => {
  assert.deepEqual([...matchTerminals([chat], [terminal])], ['a'])
  for (const peers of [
    [],
    [terminal, terminal],
    [{ ...terminal, cwd: '/other' }],
    [{ ...terminal, start: 3000 }],
    [{ ...terminal, resume: 'b' }],
  ])
    assert.equal(matchTerminals([chat], peers).size, 0)
})
test('overlapping launches stay unconfirmed, resume selects only its exact UUID', () => {
  const chats = [chat, { ...chat, id: 'b' }]
  assert.equal(matchTerminals(chats, [terminal]).size, 0)
  assert.deepEqual([...matchTerminals(chats, [{ ...terminal, resume: 'b', start: 30000 }])], ['b'])
})
