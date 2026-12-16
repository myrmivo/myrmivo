import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { resumeTarget } from '../src/cli/setup/resume.ts'

test('explicit resume selects only a unique saved id in the current profile', () => {
  const home = mkdtempSync(join(tmpdir(), 'myr-resume-'))
  const dir = join(home, 'codex', 'sessions', '2026', '12', '17')
  const id = '00000000-0000-7000-8000-0000ab12cd34'
  const name = '@codex-test-ab12cd34'
  assert.throws(() => resumeTarget(home, name))
  mkdirSync(dir, { recursive: true })
  const save = (id) => writeFileSync(join(dir, 'rollout-2026-12-17T00-00-00-' + id + '.jsonl'), '')
  save(id)
  save(id.replace('ab12cd34', '12345678'))
  assert.equal(resumeTarget(home, name), id)
  assert.equal(resumeTarget(home, name.slice(1)), id)
  for (const other of ['--last', name + '-2', '../' + name, '@claude-test-ab12cd34'])
    assert.throws(() => resumeTarget(home, other))
  save('1' + id.slice(1))
  assert.throws(() => resumeTarget(home, name))
  assert.equal(resumeTarget(home, id), id)
})
