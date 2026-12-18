import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, readlinkSync, writeFileSync } from 'node:fs'
import assert from 'node:assert/strict'

// Two synthetic client versions and one real local backend on a separate port.
const home = mkdtempSync('/private/tmp/myr-update-')
const project = 'myrmivo-' + createHash('sha256').update(home).digest('hex').slice(0, 16)
const env = {
  ...process.env,
  MYRMIVO_HOME: home,
  MYRMIVO_TEST_COMPOSE: '1',
  MYRMIVO_NO_BROWSER: '1',
}
const read = (file) => readFileSync(file, 'utf8')
const sourceVersion = JSON.parse(read('client/package.json')).version
function build(version) {
  const base = mkdtempSync(home + '/build-')
  execFileSync('tar', ['xf', process.argv[2], '-C', base])
  const dir = base + '/package/'
  for (const name of ['dist/cli.mjs', 'dist/connector.mjs', 'compose.yaml']) {
    const file = dir + name
    writeFileSync(
      file,
      read(file)
        .replaceAll('127.0.0.1:17891', '127.0.0.1:17941')
        .replaceAll('version: "' + sourceVersion + '"', 'version: "' + version + '"')
        .replace('  app:\n', '  app:\n    labels: ["test.release=' + version + '"]\n'),
    )
  }
  return dir + 'dist/cli.mjs'
}
const prior = build('0.0.9'),
  next = build('0.1.0'),
  bad = build('0.1.1')
const invalid = bad.replace('dist/cli.mjs', 'compose.yaml')
writeFileSync(invalid, read(invalid).replace('myrmivo-web-dev:local', 'myrmivo-web-dev:missing'))
function run(file, ...args) {
  return JSON.parse(
    execFileSync(process.execPath, [file, ...args], { env, encoding: 'utf8', stdio: 'pipe' }),
  )
}
function docker(...args) {
  return execFileSync(
    'docker',
    [
      'compose',
      '-p',
      project,
      '--env-file',
      home + '/.env',
      '-f',
      home + '/current/compose.yaml',
      ...args,
    ],
    { encoding: 'utf8' },
  ).trim()
}
const sql = (q) =>
  docker('exec', '-T', 'db', 'psql', '-U', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q)
try {
  const old = run(prior)
  assert.equal(old.version, '0.0.9')
  assert.throws(() => run(bad), /Missing development Web image/)
  assert.equal(run(prior, 'status').pid, old.pid)
  const settings = read(home + '/.env')
  sql(
    "INSERT INTO messages(id,channel_id,body,request,personal,unknown_names,created_at) SELECT gen_random_uuid(),id,'marker','{}','{}','{}',now() FROM channels",
  )
  // Simulate schema drift only inside this disposable project.
  // Keep the migration sequence contiguous so Goose reaches the duplicate column.
  sql('CREATE TABLE saved_migrations AS SELECT * FROM myrmivo_schema_version WHERE version_id >= 8')
  sql('DELETE FROM myrmivo_schema_version WHERE version_id >= 8')
  assert.throws(() => run(next), /database migration failed version=8 SQLSTATE=42701/)
  assert.equal(readlinkSync(home + '/current'), 'versions/0.1.0')
  assert.equal(run(next, 'status').state, 'unreachable')
  assert.ok(existsSync(home + '/versions/0.0.9/cli.mjs'))
  assert.throws(() => run(prior), /Refusing downgrade/)
  sql('INSERT INTO myrmivo_schema_version SELECT * FROM saved_migrations')
  const ready = run(next)
  assert.equal(ready.version, '0.1.0')
  assert.equal(ready.backend, 'connected')
  assert.equal(run(next).pid, ready.pid)
  assert.ok(!existsSync(home + '/versions/0.0.9'))
  assert.equal(sql('SELECT body FROM messages'), 'marker')
  assert.ok(settings === read(home + '/.env'))
  console.log(
    'Preparation failure, migration failure, manual retry, history, settings and pruning passed',
  )
} finally {
  if (existsSync(home + '/current/compose.yaml')) {
    run(home + '/bin/myrmivo', 'stop')
    docker('down', '--volumes')
  }
}
