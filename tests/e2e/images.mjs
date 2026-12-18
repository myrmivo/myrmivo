// Real Docker and CLI. Substitute local images for GHCR and use isolated ports.
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
const home = mkdtempSync(
  (process.platform === 'darwin' ? '/private/tmp' : tmpdir()) + '/myr-images-',
)
const project = 'myrmivo-' + createHash('sha256').update(home).digest('hex').slice(0, 16)
const docker = (...args) => execFileSync('docker', args, { encoding: 'utf8' }).trim()
const app = process.argv[2] || 'myrmivo-dev:local'
const web = process.argv[3] || 'myrmivo-web-dev:local'
const env = {
  ...process.env,
  MYRMIVO_HOME: home,
  MYRMIVO_NO_BROWSER: '1',
  MYRMIVO_TEST_COMPOSE: '1',
  MYRMIVO_TEST_MCP_PORT: '17962',
}
const origin = 'http://127.0.0.1:17961'
const digest = (key) => 'sha256:' + key.repeat(64)
const ref = (service, key) => 'ghcr.io/myrmivo/myrmivo:' + service + '-v1@' + digest(key)
const read = (file) => readFileSync(file, 'utf8')
cpSync('client/dist', home + '/cli', { recursive: true })
const manifest = read('client/compose.yaml')
  .replace('myrmivo-dev:local', ref('app', 'a'))
  .replace('myrmivo-web-dev:local', ref('web', 'b'))
  .replace('17891', '17961')
writeFileSync(home + '/cli/compose.yaml', manifest)
for (const name of ['cli', 'connector']) {
  const file = home + '/cli/' + name + '.mjs'
  let source = read(file).replaceAll('127.0.0.1:17891', '127.0.0.1:17961')
  if (name === 'cli') {
    // Only change registry discovery and Docker refs, leaving selection and rollback intact.
    source = source.replace(
      /async function resolveImages\([^)]*\) \{/,
      (match) => match + 'return JSON.parse(process.env.FIXTURE);',
    )
  }
  writeFileSync(file, source)
}
const refs = {
  [ref('app', 'a')]: app,
  [ref('web', 'b')]: web,
  [ref('web', 'c')]: project + ':new',
  [ref('web', 'd')]: project + ':bad',
  [ref('app', 'e')]: project + ':server',
}
const binary = execFileSync('which', ['docker'], { encoding: 'utf8' }).trim()
writeFileSync(
  home + '/docker',
  `#!/usr/bin/env node
const fs=require('node:fs'),args=process.argv.slice(2)
const refs=${JSON.stringify(refs)}
if(args[0]==='compose' && args.includes('-f')){
 const i=args.indexOf('-f')+1
 let manifest=fs.readFileSync(args[i],'utf8')
 for(const [pin,local] of Object.entries(refs))manifest=manifest.replace(pin,local)
 args[i]=process.env.MYRMIVO_HOME+'/test.yaml'
 fs.writeFileSync(args[i],manifest)
}
process.exit(require('node:child_process').spawnSync(${JSON.stringify(binary)},args.map(a=>refs[a]||a),{stdio:'inherit'}).status??1)
`,
  { mode: 0o700 },
)
env.PATH = home + ':' + env.PATH
function run(key, mode = 'auto', command = 'start', server = 'a') {
  const result = execFileSync(process.execPath, [home + '/cli/cli.mjs', command], {
    encoding: 'utf8',
    env: {
      ...env,
      MYRMIVO_IMAGES: mode,
      FIXTURE: JSON.stringify({ app: digest(server), web: digest(key) }),
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  })
  return JSON.parse(result)
}
const ids = () =>
  ['app', 'db', 'web'].map((service) =>
    docker(
      'ps',
      '-q',
      '--filter',
      'label=com.docker.compose.project=' + project,
      '--filter',
      'label=com.docker.compose.service=' + service,
    ),
  )
const html = async () => await (await fetch(origin, { headers: { Connection: 'close' } })).text()
try {
  const build = (tag, source) =>
    execFileSync('docker', ['build', '-q', '-t', project + ':' + tag, '-'], { input: source })
  build(
    'new',
    'FROM ' +
      web +
      '\nCOPY <<EOF /public/index.html\n<script src="/test.js"></script>updated\nEOF\nCOPY <<EOF /public/test.js\nconsole.log(1)\nEOF\n',
  )
  build('bad', 'FROM ' + web + '\nENTRYPOINT ["/missing"]\n')
  build('server', 'FROM ' + app + '\nLABEL fixture=server\n')
  const compose = (...args) =>
    docker(
      'compose',
      '-p',
      project,
      '--env-file',
      home + '/.env',
      '-f',
      home + '/test.yaml',
      ...args,
    )
  const sql = (q) =>
    compose('exec', '-T', 'db', 'psql', '-U', 'postgres', '-At', '-v', 'ON_ERROR_STOP=1', '-c', q)
  let db
  if (process.argv[4]) {
    const legacy = manifest
      .replace(/  web:\n    image: .*\n/, '')
      .replace(ref('app', 'a'), process.argv[4])
    writeFileSync(home + '/test.yaml', legacy)
    writeFileSync(
      home + '/.env',
      ['DB_PASSWORD', 'OWNER_TOKEN', 'CONNECTOR_TOKEN']
        .map((k) => 'MYRMIVO_' + k + '=' + randomBytes(32).toString('hex'))
        .join('\n') + '\n',
      { mode: 0o600 },
    )
    compose('up', '-d', '--wait')
    for (let i = 0; i < 60; i++) {
      if (
        await fetch(origin + '/ready', { headers: { Connection: 'close' } }).then(
          (r) => r.ok,
          () => false,
        )
      )
        break
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    assert.match(await html(), /script/)
    db = ids()[1]
    sql(
      "INSERT INTO messages(id,channel_id,body,request,personal,unknown_names,created_at) SELECT gen_random_uuid(),id,'marker','{}','{}','{}',now() FROM channels",
    )
  }
  const first = run('b')
  if (db) {
    assert.equal(db, ids()[1])
    assert.equal(sql('SELECT body FROM messages'), 'marker')
    console.log('Legacy database and history preserved')
  }
  const initial = ids()
  assert.ok(initial.every(Boolean))
  assert.match(await html(), /script/)
  assert.equal(run('c').pid, first.pid)
  const after = ids()
  assert.deepEqual(after.slice(0, 2), initial.slice(0, 2))
  assert.notEqual(after[2], initial[2])
  assert.match(await html(), /updated/)
  run('c', 'rollback')
  assert.doesNotMatch(await html(), /updated/)
  run('c')
  assert.doesNotMatch(await html(), /updated/)
  run('d')
  assert.doesNotMatch(await html(), /updated/)
  assert.equal(JSON.parse(read(home + '/images-v1.json')).rejected.web, digest('d'))
  const prior = ids()
  run('b', 'auto', 'start', 'e')
  const next = ids()
  assert.notEqual(next[0], prior[0])
  assert.deepEqual(next.slice(1), prior.slice(1))
  assert.equal(run('b', 'offline').pid, first.pid)
  assert.deepEqual(ids(), next)
  console.log(
    'Web-only and server-only updates, PID, offline, rollback and bad image recovery passed',
  )
} finally {
  if (existsSync(home + '/current/compose.yaml')) run('b', 'offline', 'stop')
  if (existsSync(home + '/test.yaml'))
    docker(
      'compose',
      '-p',
      project,
      '--env-file',
      home + '/.env',
      '-f',
      home + '/test.yaml',
      'down',
      '--volumes',
    )
  for (const tag of ['bad', 'new', 'server'])
    if (docker('images', '-q', project + ':' + tag)) docker('image', 'rm', project + ':' + tag)
}
