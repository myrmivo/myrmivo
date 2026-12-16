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
  return 'Restart the isolated Codex CLI to apply Myrmivo permissions.'
}
