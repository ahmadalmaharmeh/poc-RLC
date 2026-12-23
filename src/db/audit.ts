import type { Db } from './pool.js';

export async function audit(
  db: Db,
  e: { leadId?: string | null; callSessionId?: string | null; type: string; payload?: Record<string, unknown> },
): Promise<void> {
  await db.query(`INSERT INTO audit_events (lead_id, call_session_id, event_type, payload) VALUES ($1, $2, $3, $4)`, [
    e.leadId ?? null,
    e.callSessionId ?? null,
    e.type,
    JSON.stringify(e.payload ?? {}),
  ]);
}

/** Returns true the first time an event key is seen, false for duplicates. */
export async function claimWebhookEvent(db: Db, provider: string, eventKey: string): Promise<boolean> {
  const res = await db.query(
    `INSERT INTO webhook_events (provider, event_key) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
    [provider, eventKey],
  );
  return (res.rowCount ?? 0) > 0;
}
