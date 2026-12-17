import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

// Only a successful insert authorizes a handoff. A surviving started row
// requires reconciliation, even when the adapter might never have run.
export class Journal {
  readonly id: string
  private db: DatabaseSync
  constructor(path: string) {
    this.db = new DatabaseSync(path)
    this.db.exec(`PRAGMA busy_timeout=3000;
      PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS identity (singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS receipts (delivery TEXT PRIMARY KEY) STRICT;
      CREATE TABLE IF NOT EXISTS desktop_receipts (
        marker TEXT PRIMARY KEY, binding TEXT NOT NULL, delivery TEXT NOT NULL,
        attempt INTEGER NOT NULL, expires INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS attempts (
        delivery TEXT PRIMARY KEY, binding TEXT NOT NULL,
        state TEXT NOT NULL CHECK(state IN ('started','accepted','confirmed','uncertain'))
      ) STRICT`)
    this.db.prepare('INSERT OR IGNORE INTO identity VALUES(1,?)').run(randomUUID())
    this.id = String(this.db.prepare('SELECT id FROM identity WHERE singleton=1').get()!.id)
  }
  begin(delivery: string, binding: string) {
    return (
      this.db
        .prepare("INSERT INTO attempts VALUES (?,?,'started') ON CONFLICT DO NOTHING")
        .run(delivery, binding).changes === 1
    )
  }
  expectDesktop(marker: string, binding: string, delivery: string, attempt: number) {
    this.db.prepare('DELETE FROM desktop_receipts WHERE expires<=?').run(Date.now())
    this.db
      .prepare('INSERT INTO desktop_receipts VALUES (?,?,?,?,?)')
      .run(marker, binding, delivery, attempt, Date.now() + 86400000)
  }
  async confirmDesktop(
    marker: string,
    binding: string,
    ack: (delivery: string, attempt: number) => Promise<void>,
  ) {
    const row = this.db
      .prepare(
        'SELECT delivery,attempt FROM desktop_receipts WHERE marker=? AND binding=? AND expires>?',
      )
      .get(marker, binding, Date.now())
    if (!row) return
    const key = Number(row.attempt) === 1 ? String(row.delivery) : row.delivery + ':' + row.attempt
    // A failed queued ACK may still be awaiting reconciliation. Preserve the
    // stronger receipt so that a restart never downgrades it to queued.
    this.db
      .prepare(
        "INSERT OR IGNORE INTO receipts SELECT delivery FROM attempts WHERE delivery=? AND binding=? AND state='accepted'",
      )
      .run(key, binding)
    await ack(String(row.delivery), Number(row.attempt))
    this.db.prepare('DELETE FROM desktop_receipts WHERE marker=?').run(marker)
  }
  record(
    delivery: string,
    binding: string,
    state: 'accepted' | 'confirmed' | 'uncertain' | 'delivered',
  ) {
    if (state === 'delivered') {
      this.db
        .prepare(
          "INSERT OR IGNORE INTO receipts SELECT delivery FROM attempts WHERE delivery=? AND binding=? AND state='started'",
        )
        .run(delivery, binding)
      state = 'accepted'
    }
    const expected = state === 'confirmed' ? 'accepted' : 'started'
    const result = this.db
      .prepare('UPDATE attempts SET state=? WHERE delivery=? AND binding=? AND state=?')
      .run(state, delivery, binding, expected)
    // Reconciliation can finish while the original acknowledgement is in flight.
    if (
      !result.changes &&
      state === 'confirmed' &&
      this.db
        .prepare("SELECT 1 FROM attempts WHERE delivery=? AND binding=? AND state='confirmed'")
        .get(delivery, binding)
    )
      return
    if (!result.changes) throw new Error('Invalid delivery transition or binding')
  }
  pending() {
    return this.db
      .prepare("SELECT delivery,binding,state FROM attempts WHERE state!='confirmed'")
      .all()
  }
  // Run once after acquiring the exclusive connector lock, before polling.
  recover() {
    this.db.exec(
      "UPDATE attempts SET state=CASE WHEN delivery IN (SELECT delivery FROM receipts) THEN 'accepted' ELSE 'uncertain' END WHERE state='started'",
    )
  }
  async reconcile(ack: (binding: string, delivery: string, state: string) => Promise<unknown>) {
    for (const row of this.pending()) {
      if (row.state !== 'accepted' && row.state !== 'uncertain') continue
      const delivery = String(row.delivery),
        binding = String(row.binding)
      try {
        await ack(
          binding,
          delivery,
          row.state === 'accepted'
            ? this.db.prepare('SELECT 1 FROM receipts WHERE delivery=?').get(delivery)
              ? 'delivered'
              : 'queued'
            : 'uncertain',
        )
        this.db
          .prepare("UPDATE attempts SET state='confirmed' WHERE delivery=? AND state=?")
          .run(delivery, row.state)
      } catch {
        /* Leave the acknowledgement pending. Never re-open the handoff. */
      }
    }
  }
  close() {
    this.db.close()
  }
}
