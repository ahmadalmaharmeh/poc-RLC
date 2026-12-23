import type { Db } from '../../db/pool.js';
import { canTransition, isTerminalCallStatus, type CallStatus } from '../../domain/types.js';

export interface CallSession {
  id: string;
  queueItemId: string;
  leadId: string;
  attemptNumber: number;
  twilioCallSid: string | null;
  twilioStreamSid: string | null;
  /** Caller ID the call was placed from. */
  callerNumber: string | null;
  status: CallStatus;
  recordingEnabled: boolean;
  transcriptStatus: 'open' | 'complete' | 'incomplete';
  collectedInformation: Record<string, unknown>;
  startedAt: Date | null;
  endedAt: Date | null;
  streamClosedAt: Date | null;
  finalizedAt: Date | null;
}

interface Row {
  id: string;
  queue_item_id: string;
  lead_id: string;
  attempt_number: number;
  twilio_call_sid: string | null;
  twilio_stream_sid: string | null;
  caller_number: string | null;
  status: CallStatus;
  recording_enabled: boolean;
  transcript_status: 'open' | 'complete' | 'incomplete';
  collected_information: Record<string, unknown>;
  started_at: Date | null;
  ended_at: Date | null;
  stream_closed_at: Date | null;
  finalized_at: Date | null;
}

const map = (r: Row): CallSession => ({
  id: r.id,
  queueItemId: r.queue_item_id,
  leadId: r.lead_id,
  attemptNumber: r.attempt_number,
  twilioCallSid: r.twilio_call_sid,
  twilioStreamSid: r.twilio_stream_sid,
  callerNumber: r.caller_number ?? null,
  status: r.status,
  recordingEnabled: r.recording_enabled,
  transcriptStatus: r.transcript_status,
  collectedInformation: r.collected_information,
  startedAt: r.started_at,
  endedAt: r.ended_at,
  streamClosedAt: r.stream_closed_at,
  finalizedAt: r.finalized_at,
});

export class CallSessionRepository {
  async create(db: Db, p: { queueItemId: string; leadId: string; attemptNumber: number; recordingEnabled: boolean; callerNumber?: string | null }): Promise<string> {
    const { rows } = await db.query<{ id: string }>(
      `INSERT INTO call_sessions (queue_item_id, lead_id, attempt_number, recording_enabled, caller_number)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [p.queueItemId, p.leadId, p.attemptNumber, p.recordingEnabled, p.callerNumber ?? null],
    );
    return rows[0]!.id;
  }

  async getById(db: Db, id: string, forUpdate = false): Promise<CallSession | null> {
    const { rows } = await db.query<Row>(`SELECT * FROM call_sessions WHERE id = $1 ${forUpdate ? 'FOR UPDATE' : ''}`, [id]);
    return rows[0] ? map(rows[0]) : null;
  }

  async getBySid(db: Db, sid: string, forUpdate = false): Promise<CallSession | null> {
    const { rows } = await db.query<Row>(
      `SELECT * FROM call_sessions WHERE twilio_call_sid = $1 ${forUpdate ? 'FOR UPDATE' : ''}`,
      [sid],
    );
    return rows[0] ? map(rows[0]) : null;
  }

  async attachCallSid(db: Db, id: string, sid: string): Promise<void> {
    await db.query(`UPDATE call_sessions SET twilio_call_sid = $2, updated_at = now() WHERE id = $1`, [id, sid]);
  }

  /**
   * Monotonic status update (caller holds the row lock). Returns false when the callback is stale.
   */
  async applyStatus(
    db: Db,
    session: CallSession,
    next: CallStatus,
    p: { at: Date; durationSeconds?: number | null; reason?: string | null },
  ): Promise<boolean> {
    if (!canTransition(session.status, next)) return false;
    await db.query(
      `UPDATE call_sessions
          SET status = $2,
              started_at = CASE WHEN $2 = 'in_progress' AND started_at IS NULL THEN $3 ELSE started_at END,
              ended_at = CASE WHEN $4 THEN $3 ELSE ended_at END,
              duration_seconds = COALESCE($5, duration_seconds),
              termination_reason = COALESCE($6, termination_reason),
              updated_at = now()
        WHERE id = $1`,
      [session.id, next, p.at, isTerminalCallStatus(next), p.durationSeconds ?? null, p.reason ?? null],
    );
    return true;
  }

  async markStreamStarted(db: Db, id: string, streamSid: string): Promise<void> {
    await db.query(`UPDATE call_sessions SET twilio_stream_sid = $2, updated_at = now() WHERE id = $1`, [id, streamSid]);
  }

  async markStreamClosed(db: Db, id: string, transcriptStatus: 'complete' | 'incomplete'): Promise<void> {
    await db.query(
      `UPDATE call_sessions SET stream_closed_at = COALESCE(stream_closed_at, now()), transcript_status = $2, updated_at = now()
        WHERE id = $1`,
      [id, transcriptStatus],
    );
  }

  async setNovaSessionId(db: Db, id: string, novaSessionId: string): Promise<void> {
    await db.query(`UPDATE call_sessions SET nova_session_id = $2, updated_at = now() WHERE id = $1`, [id, novaSessionId]);
  }

  async mergeCollected(db: Db, id: string, patch: Record<string, unknown>): Promise<void> {
    await db.query(
      `UPDATE call_sessions SET collected_information = collected_information || $2::jsonb, updated_at = now() WHERE id = $1`,
      [id, JSON.stringify(patch)],
    );
  }

  /** Sessions in a terminal state whose stream never closed cleanly — candidates for the sweeper. */
  async findStuckForFinalization(db: Db, graceSeconds: number, limit = 50): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      `SELECT id FROM call_sessions
        WHERE finalized_at IS NULL AND ended_at IS NOT NULL AND ended_at < now() - make_interval(secs => $1)
        LIMIT $2`,
      [graceSeconds, limit],
    );
    return rows.map((r) => r.id);
  }

  /** Sessions that never got a terminal callback (lost webhook): fail them so the lead is retried. */
  async failAbandoned(db: Db, olderThanMinutes: number): Promise<string[]> {
    const { rows } = await db.query<{ id: string }>(
      `UPDATE call_sessions SET status = 'failed', ended_at = now(), termination_reason = 'abandoned', updated_at = now()
        WHERE finalized_at IS NULL AND ended_at IS NULL AND created_at < now() - make_interval(mins => $1)
        RETURNING id`,
      [olderThanMinutes],
    );
    return rows.map((r) => r.id);
  }
}
