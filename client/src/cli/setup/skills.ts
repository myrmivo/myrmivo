import { installSkills, removeSkills } from 'skills'
import { isAbsolute } from 'node:path'
import pkg from '../../../package.json' with { type: 'json' }

const opts = {
  scope: 'global',
  agents: ['codex', 'claude-code'],
  lockfile: false,
  telemetry: false,
} as const
const ref = (pkg as { myrmivo?: { ref: string } }).myrmivo?.ref
const local = process.env.MYRMIVO_TEST_SKILL
if (
  !process.env.HOME ||
  (!process.env.HOME.startsWith('/private/tmp/myr') &&
    !(ref?.match(/^[0-9a-f]{40}$/) && process.env.MYRMIVO_HOME === process.env.HOME)) ||
  process.env.CODEX_HOME !== process.env.HOME + '/codex' ||
  process.env.CLAUDE_CONFIG_DIR !== process.env.HOME + '/claude'
)
  throw Error('Requires isolated test profiles')
if (process.argv[2] === 'remove') {
  await removeSkills(['myrmivo'], opts)
} else {
  if (!local && !ref?.match(/^[0-9a-f]{40}$/)) throw Error('No pinned Skill revision')
  if (local && !isAbsolute(local)) throw Error('Use an absolute local Skill path')
  await installSkills(local || 'myrmivo/myrmivo', {
    ...opts,
    ref: local ? undefined : ref,
    mode: 'symlink',
    skills: ['myrmivo'],
  })
}
