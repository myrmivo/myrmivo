import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

export function retryImage(manifest: string, stderr: string, service = 'app') {
  if (!/\b(?:unauthorized|denied)\b/i.test(stderr) || /permission denied/i.test(stderr)) return
  if (service === 'web')
    return /^  web:\s*\n    image: (ghcr\.io\/myrmivo\/myrmivo:web-v1@sha256:[a-f0-9]{64})\r?$/m.exec(
      manifest,
    )?.[1]
  if (service !== 'app') return
  return /^  app:\s*\n    image: (ghcr\.io\/myrmivo\/myrmivo:(?:app-v1|\d+\.\d+\.\d+)@sha256:[a-f0-9]{64})\r?$/m.exec(
    manifest,
  )?.[1]
}

export function pullApp(cwd: string, env: NodeJS.ProcessEnv, args: string[], manifest: string) {
  const options = { cwd, env, timeout: 120000, encoding: 'utf8' as const }
  const first = spawnSync('docker', args, { ...options, stdio: ['ignore', 'ignore', 'pipe'] })
  if (first.status === 0) return
  const image = first.status && retryImage(manifest, first.stderr || '', args.at(-1))
  if (!image) {
    if (first.stderr) process.stderr.write(first.stderr)
    throw Error('Docker Compose failed during pull')
  }

  // Resolve the effective context before isolating registry credentials. Keep Compose
  // and all other images on the user's original config, including plugin discovery.
  const context = spawnSync('docker', ['context', 'show'], options)
  const currentContext = context.stdout?.trim()
  if (context.status !== 0 || !currentContext) throw Error('Cannot determine active Docker context')
  const original = resolve(cwd, env.DOCKER_CONFIG || join(env.HOME || homedir(), '.docker'))
  const dir = mkdtempSync(join(tmpdir(), 'myrmivo-pull-'))
  try {
    // An explicit empty registry entry prevents automatic credential helper discovery.
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ currentContext, auths: { 'ghcr.io': {} } }),
      { mode: 0o600 },
    )
    for (const name of ['contexts', 'ca.pem', 'cert.pem', 'key.pem']) {
      const file = join(original, name)
      if (existsSync(file)) symlinkSync(file, join(dir, name))
    }
    const isolated: NodeJS.ProcessEnv = { ...env, DOCKER_CONFIG: dir }
    delete isolated.DOCKER_AUTH_CONFIG
    process.stderr.write('GHCR denied access. Retrying the public Myrmivo image anonymously.\n')
    const retry = spawnSync('docker', ['pull', image], {
      ...options,
      env: isolated,
      stdio: ['ignore', 'ignore', 'inherit'],
    })
    if (retry.status !== 0) throw Error('Anonymous Myrmivo image pull failed')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
