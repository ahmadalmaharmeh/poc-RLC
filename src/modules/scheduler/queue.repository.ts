import type { Db } from '../../db/pool.js';

export interface QueueItem {
  id: string;
  batchId: string;
  leadId: string;
  attempts: number;
  status: string;
}

export interface ClaimedItem extends QueueItem {
  policyJson: unknown;
  agentProfileVersionId: string;
}

interface Row {
  id: string;
  batch_id: string;
  lead_id: string;
  attempts: number;
  status: string;
  policy_json?: unknown;
  agent_profile_version_id?: string;
}

const map = (r: Row): QueueItem => ({ id: r.id, batchId: r.batch_id, leadId: r.lead_id, attempts: r.attempts, status: r.status });

export class QueueRepository {
  /**
   * Atomically lease due items. FOR UPDATE SKIP LOCKED lets many workers poll concurrently
   * without ever handing the same lead to two of them.
   */
  async claimDue(db: Db, instanceId: string, limit: number, leaseSeconds: number): Promise<ClaimedItem[]> {
    const { rows } = await db.query<Row>(
      `WITH due AS (
         SELECT q.id
           FROM call_queue_items q
           JOIN call_batches b ON b.id = q.batch_id AND b.status = 'active'
           JOIN leads l ON l.id = q.lead_id AND l.do_not_call = false
          WHERE q.status = 'pending' AND q.next_attempt_at_utc <= now()
          ORDER BY q.next_attempt_at_utc
          LIMIT $2
          FOR UPDATE OF q SKIP LOCKED
       )
       UPDATE call_queue_items q
          SET status = 'claimed', locked_by = $1,
              locked_until = now() + make_interval(secs => $3), updated_at = now()
         FROM due, call_batches b
        WHERE q.id = due.id AND b.id = q.batch_id
       RETURNING q.id, q.batch_id, q.lead_id, q.attempts, q.status, b.policy_json, b.agent_profile_version_id`,
      [instanceId, limit, leaseSeconds],
    );
    return rows.map((r) => ({ ...map(r), policyJson: r.policy_json, agentProfileVersionId: r.agent_profile_version_id! }));
  }

  /**
   * Manual "call now": create or reset the (campaign, lead) item and lease it to the caller in ONE statement,
   * so a running worker can never grab it in between. Returns null when the item is already being dialled.
   */
  async claimForManualDial(db: Db, batchId: string, leadId: string, owner: string, leaseSeconds: number): Promise<ClaimedItem | null> {
    const { rows } = await db.query<Row>(
      `WITH up AS (
         INSERT INTO call_queue_items (batch_id, lead_id, status, locked_by, locked_until)
         VALUES ($1, $2, 'claimed', $3, now() + make_interval(secs => $4))
         ON CONFLICT (batch_id, lead_id) DO UPDATE
            SET status = 'claimed', locked_by = $3, locked_until = now() + make_interval(secs => $4),
                next_attempt_at_utc = now(), updated_at = now()
          WHERE call_queue_items.status NOT IN ('claimed', 'calling')
         RETURNING id, batch_id, lead_id, attempts, status
       )
       SELECT up.*, b.policy_json, b.agent_profile_version_id FROM up JOIN call_batches b ON b.id = up.batch_id`,
      [batchId, leadId, owner, leaseSeconds],
    );
    const r = rows[0];
    return r ? { ...map(r), policyJson: r.policy_json, agentProfileVersionId: r.agent_profile_version_id! } : null;
  }

  /** Lease one specific pending item (used by the Temporal workflow that owns it). */
  async claimById(db: Db, id: string, owner: string, leaseSeconds: number): Promise<ClaimedItem | null> {
    const { rows } = await db.query<Row>(
      `UPDATE call_queue_items q
          SET status = 'claimed', locked_by = $2, locked_until = now() + make_interval(secs => $3), updated_at = now()
         FROM call_batches b
        WHERE q.id = $1 AND b.id = q.batch_id AND q.status = 'pending'
       RETURNING q.id, q.batch_id, q.lead_id, q.attempts, q.status, b.policy_json, b.agent_profile_version_id`,
      [id, owner, leaseSeconds],
    );
    const r = rows[0];
    return r ? { ...map(r), policyJson: r.policy_json, agentProfileVersionId: r.agent_profile_version_id! } : null;
  }

  /** Create or reset the (campaign, lead) item to pending-now. Returns null while it is being dialled. */
  async upsertPending(db: Db, batchId: string, leadId: string): Promise<QueueItem | null> {
    const { rows } = await db.query<Row>(
      `INSERT INTO call_queue_items (batch_id, lead_id) VALUES ($1, $2)
       ON CONFLICT (batch_id, lead_id) DO UPDATE
          SET status = 'pending', next_attempt_at_utc = now(), locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE call_queue_items.status NOT IN ('claimed', 'calling')
       RETURNING id, batch_id, lead_id, attempts, status`,
      [batchId, leadId],
    );
    return rows[0] ? map(rows[0]) : null;
  }

  async latestSessionId(db: Db, queueItemId: string): Promise<string | null> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM call_sessions WHERE queue_item_id = $1 ORDER BY created_at DESC LIMIT 1`,
      [queueItemId],
    );
    return rows[0]?.id ?? null;
  }

  /** Lease expired without dispatch (worker crashed): make the item claimable again. */
  async reclaimExpiredLeases(db: Db): Promise<number> {
    const res = await db.query(
      `UPDATE call_queue_items SET status = 'pending', locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE status = 'claimed' AND locked_until < now()`,
    );
    return res.rowCount ?? 0;
  }

  /** Return a claimed item to the pool without consuming an attempt (e.g. outside calling window). */
  async release(db: Db, id: string, retryAt: Date): Promise<void> {
    await db.query(
      `UPDATE call_queue_items SET status = 'pending', next_attempt_at_utc = $2, locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1`,
      [id, retryAt],
    );
  }

  async markCalling(db: Db, id: string): Promise<number> {
    const { rows } = await db.query<{ attempts: number }>(
      `UPDATE call_queue_items SET status = 'calling', attempts = attempts + 1, locked_until = NULL, updated_at = now()
        WHERE id = $1 RETURNING attempts`,
      [id],
    );
    return rows[0]!.attempts;
  }

  async getById(db: Db, id: string, forUpdate = false): Promise<QueueItem | null> {
    const { rows } = await db.query<Row>(`SELECT * FROM call_queue_items WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
    return rows[0] ? map(rows[0]) : null;
  }

  async setState(
    db: Db,
    id: string,
    status: 'pending' | 'awaiting_analysis' | 'completed' | 'exhausted' | 'manual_review' | 'cancelled',
    opts: { nextAttemptAt?: Date; lastOutcome?: string } = {},
  ): Promise<void> {
    await db.query(
      `UPDATE call_queue_items
          SET status = $2, next_attempt_at_utc = COALESCE($3, next_attempt_at_utc),
              last_outcome = COALESCE($4, last_outcome), locked_by = NULL, locked_until = NULL, updated_at = now()
        WHERE id = $1`,
      [id, status, opts.nextAttemptAt ?? null, opts.lastOutcome ?? null],
    );
  }

  async activeCallsForBatch(db: Db, batchId: string): Promise<number> {
    const { rows } = await db.query<{ n: string }>(
      `SELECT count(*) AS n FROM call_sessions s JOIN call_queue_items q ON q.id = s.queue_item_id
        WHERE q.batch_id = $1 AND s.finalized_at IS NULL AND s.status IN ('initiated', 'ringing', 'in_progress')
          AND s.created_at > now() - interval '3 hours'`,
      [batchId],
    );
    return Number(rows[0]!.n);
  }
}
