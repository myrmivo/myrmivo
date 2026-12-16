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

import { mcpConfig, setPermissions } from '../src/ipc/config.ts'
test('isolated consent grants exactly four tools, is reversible and preserves UI settings', () => {
  const server = mcpConfig('fixture', 17892)
  const source = '[tui]\nx = true\n' + server + '\n[other]\nkey = 1\n'
  const allowed = setPermissions(source, server, true)
  assert.deepEqual(
    [...allowed.matchAll(/\[mcp_servers\.myrmivo\.tools\.(\w+)\]\napproval_mode = "approve"/g)].map(
      (m) => m[1],
    ),
    ['list', 'whoami', 'status', 'send'],
  )
  assert.equal(setPermissions(allowed, server, true), allowed)
  assert.equal(setPermissions(allowed, server, false), source)
  assert.equal(ownedSection(allowed, server) !== null, true)
  assert.throws(() => setPermissions(source, mcpConfig('other', 17892), true))
  assert.throws(() =>
    setPermissions(
      source + '[mcp_servers.myrmivo.tools.send]\napproval_mode = "prompt"\n',
      server,
      true,
    ),
  )
})

test('permissions already saved by Codex survive grant and revoke', () => {
  const server = mcpConfig('fixture', 17892)
  const source = server + '\n[mcp_servers.myrmivo.tools.send]\napproval_mode = "approve"\n'
  const allowed = setPermissions(source, server, true)
  assert.equal(allowed.match(/# myrmivo-cli/g).length, 3)
  assert.equal(setPermissions(allowed, server, false), source)
})
