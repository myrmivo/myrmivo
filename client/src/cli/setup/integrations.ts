import { ownedSection } from '../../ipc/config.js'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs'
import { installation } from '../../ipc/home.js'

export function integrations(action: 'install' | 'remove') {
  const { home } = installation()
  const script = join(home, 'current/skills.mjs')
  if (!existsSync(script) || !process.env.MYRMIVO_TEST_SKILL) return
  if (!home.startsWith('/private/tmp/myr')) throw Error('Use an isolated test directory')
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    CODEX_HOME: join(home, 'codex'),
    CLAUDE_CONFIG_DIR: join(home, 'claude'),
    MYRMIVO_TEST_SKILL: process.env.MYRMIVO_TEST_SKILL,
  }
  execFileSync(process.execPath, [script, action], { env, cwd: home, stdio: 'inherit' })
  if (action === 'install') {
    for (const path of ['.agents', 'claude']) {
      if (!existsSync(join(home, path, 'skills/myrmivo/SKILL.md')))
        throw Error('Skill installation incomplete')
    }
  } else {
    const path = join(home, 'codex/config.toml')
    const key = join(home, 'run/mcp-secret')
    if (existsSync(path) && existsSync(key)) {
      const secret = readFileSync(key, 'utf8')
      const port = Number(process.env.MYRMIVO_TEST_MCP_PORT || 17892)
      const expected =
        '[mcp_servers.myrmivo]\nurl = "http://127.0.0.1:' +
        port +
        '/mcp"\nhttp_headers = { Authorization = "Bearer ' +
        secret +
        '" }\n'
      const remainder = ownedSection(readFileSync(path, 'utf8'), expected)
      if (remainder !== null) {
        if (!remainder.trim()) unlinkSync(path)
        else writeFileSync(path, remainder)
      }
    }
  }
}
