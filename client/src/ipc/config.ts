// Treat unrelated sections added by the Codex UI as user-owned.
export function ownedSection(source: string, expected: string) {
  const start = source.search(/^\[mcp_servers\.myrmivo\]\s*$/m)
  if (start < 0) return null
  const tail = source.slice(start + 1)
  const next = tail.search(/^\s*\[/m)
  const end = next === -1 ? source.length : start + 1 + next
  if (source.slice(start, end).trim() !== expected.trim()) return null
  return source.slice(0, start) + source.slice(end)
}

export function mcpConfig(secret: string, port: number) {
  return (
    '[mcp_servers.myrmivo]\nurl = "http://127.0.0.1:' +
    port +
    '/mcp"\nhttp_headers = { Authorization = "Bearer ' +
    secret +
    '" }\n'
  )
}

// Codex can persist a user's choices one tool at a time. Mark only additions
// made here so uninstall and revoke leave all existing choices alone.
export function setPermissions(source: string, expected: string, allow: boolean) {
  if (ownedSection(source, expected) === null || !source.includes(expected))
    throw Error('Cannot verify the isolated Myrmivo server')
  let base = source
  let additions = ''
  for (const tool of ['list', 'whoami', 'status', 'send']) {
    const section = '[mcp_servers.myrmivo.tools.' + tool + ']'
    const permission = section + '\napproval_mode = "approve"'
    const managed = permission + ' # myrmivo-cli\n'
    base = base.replace(managed, '')
    if (!allow) continue
    const index = base.indexOf(section)
    if (index < 0) additions += managed
    else if (!base.slice(index).startsWith(permission + '\n') && base.slice(index) !== permission)
      throw Error('Existing Myrmivo tool configuration differs')
  }
  return base.replace(expected, () => expected + additions)
}
