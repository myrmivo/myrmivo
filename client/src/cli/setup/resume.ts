import { existsSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/

// Resolve only an explicit selection. Never route a pending question to
// whichever conversation happens to be the newest in this profile.
export function resumeTarget(home: string, selection: string) {
  if (uuid.test(selection)) return selection
  const match = /^@?codex-test-([0-9a-f]{8})$/.exec(selection)
  if (!match) throw Error('Expected an exact @codex-test-xxxxxxxx name or Codex session UUID')
  const dir = join(home, 'codex', 'sessions')
  const ids = new Set<string>()
  if (existsSync(dir)) {
    for (const entry of readdirSync(dir, { recursive: true, withFileTypes: true })) {
      if (
        !entry.isFile() ||
        !entry.name.startsWith('rollout-') ||
        !entry.name.endsWith(match[1] + '.jsonl')
      )
        continue
      const id = entry.name.slice(-42, -6)
      if (uuid.test(id)) ids.add(id)
    }
  }
  if (ids.size !== 1)
    throw Error('Cannot identify one saved Codex session. Use the full session UUID.')
  return [...ids][0]
}
