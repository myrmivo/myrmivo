import { createHash, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export const services = ['app', 'web'] as const
export type Service = (typeof services)[number]
export type Images = Record<Service, string>
export type State = { current: Images; previous?: Images; rejected?: Images }
const repository = 'myrmivo/myrmivo'
const valid = (value: unknown): value is string =>
  typeof value === 'string' && /^sha256:[a-f0-9]{64}$/.test(value)
export function image(service: Service, digest: string) {
  if (!valid(digest)) throw Error('Invalid image digest')
  return 'ghcr.io/' + repository + ':' + service + '-v1@' + digest
}

// Only the fixed public GHCR repository supplies updates. Hash the exact
// multi-platform index Docker will pull, never interpolate a remote URL or tag.
export async function resolveImages(request = fetch): Promise<Images> {
  const signal = AbortSignal.timeout(6000)
  const options = { signal, redirect: 'error' as const }
  const auth = await request(
    'https://ghcr.io/token?service=ghcr.io&scope=repository:' + repository + ':pull',
    options,
  )
  if (!auth.ok) throw Error('Registry unavailable')
  const { token } = (await auth.json()) as { token: string }
  if (!token) throw Error('Missing registry token')
  async function resolve(service: Service) {
    const response = await request(
      'https://ghcr.io/v2/' + repository + '/manifests/' + service + '-v1',
      {
        ...options,
        headers: {
          Authorization: 'Bearer ' + token,
          Accept:
            'application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json',
        },
      },
    )
    if (!response.ok) throw Error('Channel unavailable')
    const body = await response.text()
    const digest = 'sha256:' + createHash('sha256').update(body).digest('hex')
    if (response.headers.get('docker-content-digest') !== digest)
      throw Error('Registry digest mismatch')
    const index = JSON.parse(body)
    for (const arch of ['amd64', 'arm64']) {
      if (
        !index.manifests?.some(
          (m: { platform?: { os: string; architecture: string }; digest: string }) =>
            m.platform?.os === 'linux' && m.platform.architecture === arch && valid(m.digest),
        )
      )
        throw Error('Incomplete image index')
    }
    return digest
  }
  const [app, web] = await Promise.all(services.map(resolve))
  return { app, web }
}

export function same(a: Images, b?: Images) {
  return a.app === b?.app && a.web === b.web
}
export function bundled(manifest: string): Images {
  function read(service: Service) {
    const digest = manifest
      .split('    image: ghcr.io/' + repository + ':' + service + '-v1@')[1]
      ?.split(/\r?\n/)[0]
    if (!valid(digest)) throw Error('Missing bundled ' + service + ' image')
    return digest
  }
  return { app: read('app'), web: read('web') }
}

export function storage(home: string) {
  const path = join(home, 'images-v1.json')
  function read(): State | undefined {
    if (!existsSync(path)) return
    const state = JSON.parse(readFileSync(path, 'utf8'))
    for (const pair of [state.current, state.previous, state.rejected]) {
      if (pair !== undefined && (!valid(pair?.app) || !valid(pair?.web)))
        throw Error('Invalid installed image state')
    }
    if (!state.current) throw Error('Missing installed images')
    return state
  }
  function save(state: State) {
    const tmp = path + '.' + randomUUID()
    writeFileSync(tmp, JSON.stringify(state) + '\n', { mode: 0o600, flag: 'wx' })
    renameSync(tmp, path)
  }
  return { read, save }
}

export async function select(
  state: State | undefined,
  base: Images,
  mode: string,
  resolve = resolveImages,
): Promise<Images> {
  if (mode === 'rollback') {
    if (!state?.previous) throw Error('No previous images to restore')
    return state.previous
  }
  const fallback = state?.current ?? base
  if (mode === 'bundled') return base
  if (mode === 'offline') return fallback
  try {
    const next = await resolve()
    return same(next, state?.rejected) ? fallback : next
  } catch {
    console.error('Cannot verify both update channels. Using pinned Myrmivo images.')
    return fallback
  }
}
