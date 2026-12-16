import { createInterface } from 'node:readline/promises'
import { join } from 'node:path'
import { lstatSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { mcpConfig, setPermissions } from '../../ipc/config.ts'

export function codexPermissions(home: string, allow: boolean) {
  const path = join(home, 'codex/config.toml')
  if (!lstatSync(join(home, 'codex')).isDirectory() || !lstatSync(path).isFile())
    throw Error('Expected an isolated Codex profile')
  const secret = readFileSync(join(home, 'run/mcp-secret'), 'utf8')
  const source = readFileSync(path, 'utf8')
  const next = setPermissions(source, mcpConfig(secret, 17892), allow)
  if (next !== source) {
    const temp = path + '.' + randomUUID()
    writeFileSync(temp, next, { flag: 'wx', mode: 0o600 })
    if (readFileSync(path, 'utf8') !== source) throw Error('Codex settings changed. Retry.')
    renameSync(temp, path)
  }
  remember(home)
  return 'Restart the isolated Codex CLI to apply Myrmivo permissions.'
}

function remember(home: string) {
  try {
    writeFileSync(join(home, 'codex/.myrmivo-consent-asked'), '1', { flag: 'wx', mode: 0o600 })
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
  }
}

export async function offerPermissions(home: string) {
  if (
    !process.stdin.isTTY ||
    !process.stderr.isTTY ||
    lstatSync(join(home, 'codex/.myrmivo-consent-asked'), { throwIfNoEntry: false })
  )
    return
  const source = readFileSync(join(home, 'codex/config.toml'), 'utf8')
  const expected = mcpConfig(readFileSync(join(home, 'run/mcp-secret'), 'utf8'), 17892)
  // Respect choices already saved through Codex, including explicit prompts.
  try {
    if (setPermissions(source, expected, true) === source) return
  } catch {
    return
  }
  const terminal = createInterface({ input: process.stdin, output: process.stderr })
  try {
    const answer = await terminal.question(
      'Allow Myrmivo list, whoami, status and send (including automatic replies) in all chats in this isolated Codex profile? [y/N] ',
    )
    if (/^y(es)?$/i.test(answer.trim())) codexPermissions(home, true)
    else remember(home)
  } finally {
    terminal.close()
  }
}
