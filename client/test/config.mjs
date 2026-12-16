import { ownedSection } from '../src/ipc/config.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
test('Codex UI preferences survive MCP setup and removal', () => {
  const expected = '[mcp_servers.myrmivo]\nurl = "test"\n'
  const ui = '[tui]\nscreen_reader_detection_done = true\n'
  assert.equal(ownedSection(expected + '\n' + ui, expected).trim(), ui.trim())
  assert.equal(ownedSection(ui + expected, expected), ui)
  assert.equal(ownedSection(expected + 'extra=true\n', expected), null)
  assert.equal(ownedSection(ui, expected), null)
})
