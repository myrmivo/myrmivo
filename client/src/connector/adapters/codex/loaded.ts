type Page = { data: string[]; nextCursor: string | null }

export async function loadedThreads(
  fetchPage: (cursor: string | null) => Promise<Page>,
  target?: string,
) {
  const ids = new Set<string>()
  const seen = new Set<string>()
  let cursor: string | null = null
  do {
    const page = await fetchPage(cursor)
    for (const id of page.data) ids.add(id)
    if (target && ids.has(target)) break
    cursor = page.nextCursor
    if (cursor && seen.has(cursor)) throw Error('Repeated loaded thread cursor')
    if (cursor) seen.add(cursor)
  } while (cursor)
  return ids
}
