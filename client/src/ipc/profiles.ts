import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

export type Profiles = {
  shareLabels?: boolean
  desktopSince?: number
  desktopOnly?: boolean
  since: number
  codex?: string
  claude?: string
  excluded: string[]
  skills: Record<string, string>
  block?: string
  createdConfig?: boolean
}
export function profiles(home: string): Profiles | undefined {
  const file = join(home, 'profiles.json')
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8'))
}
