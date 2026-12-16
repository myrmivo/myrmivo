import type { Journal } from '../journal/index.js'

type Target = { binding: string; session: string; busy: boolean; online: boolean }
type Item = {
  attempt?: number
  delivery: string
  binding: string
  session: string
  expires: number
}
export async function dispatch(
  journal: Journal,
  item: Item,
  lookup: () => Target | undefined,
  handoff: (target: Target) => Promise<'accepted' | 'delivered' | 'uncertain'>,
  acknowledge: (id: string, binding: string, state: 'queued' | 'delivered') => Promise<void>,
) {
  const target = lookup()
  if (
    !target ||
    target.binding !== item.binding ||
    target.session !== item.session ||
    !target.online ||
    target.busy ||
    Date.now() >= item.expires
  )
    return 'deferred'
  const attempt = item.attempt ?? 1
  if (!Number.isSafeInteger(attempt) || attempt < 1 || !Number.isFinite(item.expires))
    return 'deferred'
  // Legacy entries without a suffix represent the first attempt.
  const key = attempt === 1 ? item.delivery : item.delivery + ':' + attempt
  if (!journal.begin(key, item.binding)) return 'reconcile'
  let outcome: 'accepted' | 'delivered' | 'uncertain' = 'uncertain'
  try {
    outcome = await handoff(target)
  } catch {
    /* a closed connection cannot prove non-delivery */
  }
  journal.record(key, item.binding, outcome)
  if (outcome !== 'uncertain') {
    await acknowledge(item.delivery, item.binding, outcome === 'delivered' ? 'delivered' : 'queued')
    journal.record(key, item.binding, 'confirmed')
  }
  return outcome
}
