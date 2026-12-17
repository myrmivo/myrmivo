// Each adapter awaits the entire pass before scheduling another one.
// A failed or slow handoff must not prevent another session from starting.
export async function pollSessions<T>(sessions: Iterable<T>, visit: (session: T) => Promise<void>) {
  const results = await Promise.allSettled(Array.from(sessions, async (session) => visit(session)))
  return results.filter((r) => r.status === 'rejected').length
}
