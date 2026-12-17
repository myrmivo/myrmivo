import { basename } from 'node:path'

const sensitive =
  /@|https?:|[/\\]|(?:sk-|gh[pousr]_|bearer|apikey|password|private|secret|confidential|token|key|credential|пароль|секрет|токен)|[a-z0-9]{24}|\d{7}|[a-f0-9]{8}-[a-f0-9]{4}/iu
const alphabet = 'абвгдеёжзийклмнопрстуфхцчшщъыьэюя'
const latin = 'a b v g d e e zh z i y k l m n o p r s t u f h ts ch sh sch - y - e yu ya'.split(' ')
const skip = new Set([
  'a',
  'the',
  'for',
  'and',
  'to',
  'in',
  'on',
  'of',
  'please',
  'my',
  'new',
  'chat',
  'codex',
  'claude',
  'session',
  'local',
  'с',
  'и',
  'на',
  'для',
  'по',
  'в',
  'из',
  'как',
  'сделай',
  'давай',
  'нужно',
])
function words(label: string) {
  const text = label.normalize('NFKC').toLowerCase()
  if (sensitive.test(text)) return []
  return (text.match(/[a-zа-яё0-9]+/gu) ?? [])
    .filter((w) => !skip.has(w) && !/^\d+$/.test(w))
    .map((word) =>
      word.replace(/[а-яё]/gu, (ch) => latin[alphabet.indexOf(ch)]).replaceAll('-', ''),
    )
    .filter((w) => w.length >= 2 && w.length <= 20)
}

// Use only selected display metadata. No git branches, prompts or session history.
export function address(client: 'codex' | 'claude', project?: string, title?: string) {
  const folder = project ? basename(project) : ''
  const prefix = folder.startsWith('.') ? [] : words(folder).slice(0, 2)
  const task = [...new Set(words(title ?? ''))].filter((w) => !prefix.includes(w)).slice(0, 2)
  return [client, ...prefix, ...(task.length ? task : ['session'])].join('-')
}

export function directoryEntry(
  client: 'codex' | 'claude',
  cwd: unknown,
  title: unknown,
  shareLabels = false,
) {
  const project = shareLabels && typeof cwd === 'string' ? cwd : undefined
  const task = shareLabels && typeof title === 'string' ? title : undefined
  const full = task?.normalize('NFKC').trim()
  const safe = full && !sensitive.test(full) && !/\p{C}/u.test(full) ? full : undefined
  const folder = project ? basename(project) : ''
  const slug = folder.startsWith('.') ? '' : words(folder).slice(0, 2).join('-')
  const label = client === 'codex' ? 'Codex CLI' : 'Claude Code'
  return {
    name: address(client, project, safe),
    ...(safe ? { title: safe } : {}),
    ...(slug ? { project: slug } : {}),
    description: [label, slug.replaceAll('-', ' ')].filter(Boolean).join(' · '),
  }
}

export function desktopEntry(cwd: unknown, title: string | undefined, share: boolean) {
  const entry = directoryEntry('codex', cwd, title, share)
  return { ...entry, description: entry.description.replace('Codex CLI', 'Codex Desktop') }
}
