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
