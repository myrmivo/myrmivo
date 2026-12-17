import test from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  appendFileSync,
  symlinkSync,
} from 'node:fs'
import { addClaude, installProfiles, removeProfiles } from '../src/cli/setup/profiles.ts'
import { profiles } from '../src/ipc/profiles.ts'
function setup() {
  const home = mkdtempSync(join(tmpdir(), 'myr-profiles-'))
  const c = join(home, '.codex'),
    a = join(home, '.claude')
  for (const d of [c, a + '/sessions', home + '/run', home + '/claude/skills/myrmivo'])
    mkdirSync(d, { recursive: true })
  writeFileSync(home + '/claude/skills/myrmivo/SKILL.md', 'myrmivo send')
  return { home, c, a, file: c + '/config.toml' }
}
test('profile setup preserves existing preferences and does not exclude existing Claude processes', () => {
  const { home, c, a, file } = setup()
  const old = '[model_providers.foo]\nname="test"'
  writeFileSync(file, old)
  writeFileSync(a + '/sessions/12.json', JSON.stringify({ pid: 12, procStart: 'then' }))
  installProfiles(home, c, a)
  assert.equal(profiles(home).excluded, undefined)
  assert.equal(readFileSync(file, 'utf8').match(/approval_mode/g).length, 4)
  assert.match(readFileSync(a + '/skills/myrmivo/SKILL.md', 'utf8'), /bin\/myrmivo/)
  appendFileSync(file, '\n[tui]\nsetting = true\n')
  removeProfiles(home)
  assert.equal(readFileSync(file, 'utf8'), old + '\n[tui]\nsetting = true\n')
  assert.equal(profiles(home), undefined)
  assert.equal(existsSync(c + '/skills/myrmivo'), false)
  assert.equal(existsSync(a + '/skills/myrmivo'), false)
})
test('uninstall preserves modified Skills and removes only managed config', () => {
  const { home, c, file } = setup()
  installProfiles(home, c)
  const skill = c + '/skills/myrmivo/SKILL.md'
  appendFileSync(skill, ' updated')
  removeProfiles(home)
  assert.ok(existsSync(skill))
  assert.ok(!existsSync(file))
  assert.throws(() => installProfiles(home, c), /Existing Skill/)
})
test('conflicts abort without changing either client', () => {
  const { home, c, a, file } = setup()
  symlinkSync(home + '/claude/skills/myrmivo/SKILL.md', file)
  assert.throws(() => installProfiles(home, c, a), /regular/)
  assert.equal(profiles(home), undefined)
  assert.ok(!existsSync(a + '/skills/myrmivo'))
})
test('Desktop scope starts at consent and CLI profiles do not opt in implicitly', () => {
  const { home, c } = setup()
  installProfiles(home, c)
  assert.equal(profiles(home).desktopSince, undefined)
  removeProfiles(home)
  installProfiles(home, c, undefined, false, true)
  const p = profiles(home)
  assert.equal(p.desktopOnly, true)
  assert.equal(p.desktopSince, p.since)
  removeProfiles(home)
})
test('add Claude without resetting Desktop consent, Codex settings or privacy', () => {
  const { home, c, a, file } = setup()
  installProfiles(home, c, undefined, false, true)
  const prior = profiles(home)
  const config = readFileSync(file, 'utf8')
  addClaude(home, a, prior)
  const after = profiles(home)
  assert.equal(after.claude, a)
  assert.equal(after.desktopSince, prior.desktopSince)
  assert.equal(after.shareLabels, false)
  assert.equal(readFileSync(file, 'utf8'), config)
  assert.ok(readFileSync(a + '/skills/myrmivo/SKILL.md', 'utf8').includes(home + '/bin/myrmivo'))
  assert.throws(() => addClaude(home, a, prior), /changed/)
  removeProfiles(home)
  assert.ok(!existsSync(a + '/skills/myrmivo'))
})
test('adding Claude leaves an unrelated Skill intact', () => {
  const { home, c, a } = setup()
  installProfiles(home, c)
  const prior = profiles(home)
  mkdirSync(a + '/skills/myrmivo', { recursive: true })
  const skill = a + '/skills/myrmivo/SKILL.md'
  writeFileSync(skill, 'user')
  assert.throws(() => addClaude(home, a, prior), /Existing Skill/)
  assert.equal(readFileSync(skill, 'utf8'), 'user')
  assert.deepEqual(profiles(home), prior)
})
