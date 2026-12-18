export type Agent = {
  name: string
  archived?: boolean
  online: boolean
  busy: boolean
  background?: boolean
  title?: string
  automatic?: string
  custom?: boolean
  description: string
}
const namesOrder = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
type DirectoryKey = 'myrmivo.pinnedAgents' | 'myrmivo.collapsedProjects'
export function readNames(key: DirectoryKey): string[] {
  try {
    const names = JSON.parse(localStorage.getItem(key) ?? '[]')
    if (Array.isArray(names)) return names.filter((n) => typeof n === 'string')
  } catch {
    /* Storage may be unavailable in private browsing. */
  }
  return []
}
export function saveNames(key: DirectoryKey, names: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(names))
  } catch {
    /* Keep the in-memory selection. */
  }
}
export function buildDirectory(
  agents: Agent[],
  messages: { author: string; created: string }[],
  pins: string[],
) {
  const dates = new Map<string, number>()
  for (const m of messages) dates.set(m.author, Date.parse(m.created))
  const favorites = new Set(pins)
  return agents
    .map((a) => {
      const [client, project] = a.description?.split(' · ') ?? []
      return {
        ...a,
        client,
        project: project || 'Other',
        pinned: favorites.has(a.name),
        last: dates.get(a.name) || 0,
        state: a.archived
          ? 'Archived'
          : !a.online
            ? 'Offline'
            : a.busy
              ? 'Busy'
              : a.background
                ? 'Background'
                : 'Online',
        search: [a.title, '@' + a.name, a.description].join(' ').toLowerCase(),
      }
    })
    .sort(
      (a, b) =>
        Number(b.pinned) - Number(a.pinned) ||
        Number(b.online) - Number(a.online) ||
        b.last - a.last ||
        namesOrder.compare(a.title || a.name, b.title || b.name),
    )
}
export type Roster = ReturnType<typeof buildDirectory>
