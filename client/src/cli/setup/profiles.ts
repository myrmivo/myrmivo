import { desktopBinary } from '../../ipc/desktop.ts'
import { execFileSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  rmdirSync,
} from 'node:fs'
import { join, isAbsolute } from 'node:path'
import { homedir } from 'node:os'
import { createInterface } from 'node:readline/promises'
import { profiles, type Profiles } from '../../ipc/profiles.ts'
import { mcpConfig, setPermissions } from '../../ipc/config.ts'

const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const read = (path: string) => readFileSync(path, 'utf8')
function replace(path: string, old: string, next: string) {
  const temp = path + '.' + randomUUID()
  writeFileSync(temp, next, { flag: 'wx', mode: 0o600 })
  try {
    if (!lstatSync(path).isFile() || read(path) !== old) throw Error('Profile changed during setup')
    renameSync(temp, path)
  } finally {
    if (existsSync(temp)) unlinkSync(temp)
  }
}
function safeDir(path: string) {
  if (!isAbsolute(path)) throw Error('Expected absolute profile path')
  mkdirSync(path, { recursive: true, mode: 0o700 })
  const stat = lstatSync(path)
  if (!stat.isDirectory() || stat.uid !== process.getuid?.())
    throw Error('Unsafe profile directory')
}
export function removeProfiles(home: string) {
  const p = profiles(home)
  if (!p) return
  if (p.codex && p.block) {
    const file = join(p.codex, 'config.toml')
    if (existsSync(file)) {
      const text = read(file)
      if (text.includes(p.block)) {
        const next = text.replace(p.block, '')
        if (!next && p.createdConfig) unlinkSync(file)
        else replace(file, text, next)
      } else if (text.includes('[mcp_servers.myrmivo]'))
        throw Error('Myrmivo config was edited. Review ' + file + ' before uninstall.')
    }
  }
  for (const [file, hash] of Object.entries(p.skills)) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isFile() && digest(read(file)) === hash) {
      unlinkSync(file)
      const dir = join(file, '..')
      if (!readdirSync(dir).length) rmdirSync(dir)
    }
  }
  unlinkSync(join(home, 'profiles.json'))
}
function skillSource(home: string, claude: boolean) {
  const source = read(join(home, 'claude/skills/myrmivo/SKILL.md'))
  if (!claude) return source
  if (/['\r\n]/.test(home)) throw Error('Unsupported CLI installation path')
  const bin = "'" + join(home, 'bin/myrmivo') + "'"
  return source
    .replaceAll('myrmivo set_identity', bin + ' set_identity')
    .replaceAll('myrmivo send', bin + ' send')
    .replace('installed myrmivo executable', 'executable ' + bin + ' for all Myrmivo commands')
}

export function addClaude(home: string, claude: string, prior: Profiles) {
  if (!prior.codex || prior.claude) throw Error('Expected a Codex-only installation')
  const file = join(home, 'profiles.json')
  const old = JSON.stringify(prior)
  if (read(file) !== old) throw Error('Profile changed during setup')
  const dir = join(claude, 'skills', 'myrmivo')
  const skill = join(dir, 'SKILL.md')
  const source = skillSource(home, true)
  safeDir(claude)
  safeDir(join(claude, 'skills'))
  if (lstatSync(dir, { throwIfNoEntry: false })) throw Error('Existing Skill at ' + dir)
  mkdirSync(dir, { mode: 0o700 })
  try {
    writeFileSync(skill, source, { flag: 'wx', mode: 0o600 })
    replace(
      file,
      old,
      JSON.stringify({ ...prior, claude, skills: { ...prior.skills, [skill]: digest(source) } }),
    )
  } catch (error) {
    if (lstatSync(skill, { throwIfNoEntry: false })?.isFile() && read(skill) === source)
      unlinkSync(skill)
    if (!readdirSync(dir).length) rmdirSync(dir)
    throw error
  }
}

export function installProfiles(
  home: string,
  codex?: string,
  claude?: string,
  shareLabels = false,
  desktopOnly = false,
) {
  if (claude && /['\r\n]/.test(home)) throw Error('Unsupported CLI installation path')
  const p: Profiles = { since: Date.now(), shareLabels, codex, claude, skills: {} }
  if (desktopOnly && codex) {
    p.desktopOnly = true
    p.desktopSince = p.since
  }
  const file = join(home, 'profiles.json')
  const operations: (() => void)[] = []
  for (const profile of [codex, claude]) {
    if (!profile) continue
    safeDir(profile)
    const dir = join(profile, 'skills')
    safeDir(dir)
    const target = join(dir, 'myrmivo')
    if (lstatSync(target, { throwIfNoEntry: false })) throw Error('Existing Skill at ' + target)
    const skill = join(target, 'SKILL.md')
    const source = skillSource(home, profile === claude)
    p.skills[skill] = digest(source)
    operations.push(() => {
      mkdirSync(target, { mode: 0o700 })
      writeFileSync(skill, source, { flag: 'wx', mode: 0o600 })
    })
  }
  if (codex) {
    const config = join(codex, 'config.toml')
    p.createdConfig = !lstatSync(config, { throwIfNoEntry: false })
    if (!p.createdConfig && !lstatSync(config).isFile())
      throw Error('Expected regular Codex config')
    const old = p.createdConfig ? '' : read(config)
    if (/mcp_servers[^\n]*myrmivo/i.test(old)) throw Error('Existing Myrmivo config at ' + config)
    const key = join(home, 'run/mcp-secret')
    if (!existsSync(key)) writeFileSync(key, randomUUID(), { flag: 'wx', mode: 0o600 })
    const base = mcpConfig(read(key), Number(process.env.MYRMIVO_TEST_MCP_PORT || 17892))
    p.block = (old && !old.endsWith('\n') ? '\n' : '') + setPermissions(base, base, true)
    const next = old + p.block
    operations.push(() => {
      if (p.createdConfig) writeFileSync(config, next, { flag: 'wx', mode: 0o600 })
      else replace(config, old, next)
    })
  }
  writeFileSync(file, JSON.stringify(p), { flag: 'wx', mode: 0o600 })
  try {
    for (const op of operations) op()
  } catch (e) {
    removeProfiles(home)
    throw e
  }
}
export async function connectProfiles(home: string, explicit = false) {
  let p = profiles(home)
  const bundled = process.platform === 'darwin' && existsSync(desktopBinary)
  const first = !p
  const found = (name: string) => {
    try {
      execFileSync('/usr/bin/which', [name], { stdio: 'ignore' })
      return true
    } catch {
      return false
    }
  }
  const hasClaude =
    found('claude') ||
    existsSync('/Applications/Claude.app/Contents/MacOS/Claude') ||
    existsSync(join(homedir(), 'Applications/Claude.app/Contents/MacOS/Claude'))
  if (explicit && p?.codex && !p.claude && hasClaude) {
    if (!process.stdin.isTTY) throw Error('Connect requires a terminal')
    const claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
    const terminal = createInterface({ input: process.stdin, output: process.stderr })
    try {
      console.error(
        'Install the Myrmivo Skill in ' +
          claude +
          ' and connect all open and future Claude Code sessions (CLI and Desktop) to #general. Messages can start paid turns. Claude permissions still apply.',
      )
      console.error(
        p.shareLabels
          ? 'Project names and short addresses are shared. The owner sees titles.'
          : 'Project names and titles remain private.',
      )
      if (
        /^y(es)?$/i.test(
          (await terminal.question('Add Claude Code alongside Codex? [y/N] ')).trim(),
        )
      ) {
        addClaude(home, claude, p)
        p = profiles(home)
      }
    } finally {
      terminal.close()
    }
  }
  if (
    !p &&
    (explicit ||
      (!existsSync(join(home, 'skip-profiles')) && process.stdin.isTTY && process.stderr.isTTY))
  ) {
    const cli = found('codex')
    const desktopOnly = !cli && bundled
    const codex =
      desktopOnly || cli ? process.env.CODEX_HOME || join(homedir(), '.codex') : undefined
    const claude = hasClaude
      ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
      : undefined
    if (!codex && !claude) return
    if (!process.stdin.isTTY) throw Error('Connect requires a terminal')
    let shareLabels = false
    const terminal = createInterface({ input: process.stdin, output: process.stderr })
    try {
      console.error(
        'Connect all open and future supported sessions across projects to one local #general. Messages can start model turns and incur costs.',
      )
      if (codex)
        console.error(
          (desktopOnly ? 'Codex Desktop: ' : 'Codex CLI: ') +
            codex +
            ' — install Skill, enable Myrmivo list, whoami, status and send without prompts.' +
            (desktopOnly
              ? ' Read local session metadata and recent log events to verify tool calls and delivery.'
              : ' Start Codex daemon.') +
            ' Loaded chats can receive messages and start paid background turns even after closing the terminal. Stop Myrmivo to pause delivery.',
        )
      if (claude)
        console.error(
          'Claude Code (CLI and Desktop): ' +
            claude +
            ' — install Skill and connect open and future sessions. Claude permissions still apply.',
        )
      console.error(
        'The owner can see full chat titles. Project names and short task addresses are visible across projects. Choose private to omit both. Existing addresses stay fixed.',
      )
      const answer = await terminal.question('Connect these profiles? [y/private/N] ')
      shareLabels = /^y(es)?$/i.test(answer.trim())
      if (!shareLabels && answer.trim().toLowerCase() !== 'private') {
        if (!existsSync(join(home, 'skip-profiles')))
          writeFileSync(join(home, 'skip-profiles'), '', { flag: 'wx' })
        return
      }
    } finally {
      terminal.close()
    }
    installProfiles(home, codex, claude, shareLabels, desktopOnly)
    p = profiles(home)
  }
  if (p?.codex && bundled && !p.desktopSince && (first || explicit) && process.stdin.isTTY) {
    const terminal = createInterface({ input: process.stdin, output: process.stderr })
    try {
      console.error(
        'Experimental Codex Desktop in ChatGPT for Mac uses the same tools and permissions. Myrmivo checks open files and recent local chat log events for presence, delivery and sender verification. Existing and new loaded chats can start paid turns in the background.',
      )
      if (
        /^y(es)?$/i.test(
          (
            await terminal.question('Connect open and future Codex Desktop chats too? [y/N] ')
          ).trim(),
        )
      ) {
        const file = join(home, 'profiles.json')
        const old = read(file)
        if (old !== JSON.stringify(p)) throw Error('Profile changed during setup')
        p.desktopSince = Date.now()
        replace(file, old, JSON.stringify(p))
      }
    } finally {
      terminal.close()
    }
  }
  if (p?.desktopSince)
    console.error(
      'Loaded Desktop chats connect automatically. Restart ChatGPT if the tools are missing.',
    )
  if (p?.codex && !p.desktopOnly) {
    const socket = join(p.codex, 'app-server-control/app-server-control.sock')
    if (!existsSync(socket))
      execFileSync('codex', ['app-server', 'daemon', 'start'], {
        env: { ...process.env, CODEX_HOME: p.codex },
        stdio: ['ignore', 'ignore', 'inherit'],
        timeout: 60000,
      })
  }
  if ((p?.codex && !p.desktopOnly) || p?.claude)
    console.error(
      'Open sessions connect automatically. Start new chats with ' +
        [p.codex && !p.desktopOnly && 'codex', p.claude && 'Claude Code in Terminal or Desktop']
          .filter(Boolean)
          .join(' or ') +
        '. Send a first message to register.',
    )
}
