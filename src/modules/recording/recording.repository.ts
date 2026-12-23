import type { Db } from '../../db/pool.js';

export type RecordingStatus = 'pending' | 'stored' | 'failed';

export interface RecordingRow {
  id: string;
  callSessionId: string;
  sid: string;
  sourceUrl: string | null;
  status: RecordingStatus;
  bucket: string | null;
  key: string | null;
  contentType: string | null;
  durationSeconds: number | null;
  channels: number | null;
  sizeBytes: number | null;
  startedAt: Date | null;
  storedAt: Date | null;
  attempts: number;
  errorMessage: string | null;
  createdAt: Date;
}

type Raw = Record<string, unknown>;
const toRow = (r: Raw): RecordingRow => ({
  id: r.id as string,
  callSessionId: r.call_session_id as string,
  sid: r.twilio_recording_sid as string,
  sourceUrl: (r.source_url ?? null) as string | null,
  status: r.status as RecordingStatus,
  bucket: (r.s3_bucket ?? null) as string | null,
  key: (r.s3_key ?? null) as string | null,
  contentType: (r.content_type ?? null) as string | null,
  durationSeconds: (r.duration_seconds ?? null) as number | null,
  channels: (r.channels ?? null) as number | null,
  sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
  startedAt: (r.started_at ?? null) as Date | null,
  storedAt: (r.stored_at ?? null) as Date | null,
  attempts: r.attempts as number,
  errorMessage: (r.error_message ?? null) as string | null,
  createdAt: r.created_at as Date,
});

export class RecordingRepository {
  /** Idempotent: Twilio retries the status callback, and a stored recording is never reset to pending. */
  async upsertPending(
    db: Db,
    p: { callSessionId: string; sid: string; sourceUrl: string; durationSeconds: number | null; startedAt?: Date | null; channels?: number | null },
  ): Promise<void> {
    await db.query(
      `INSERT INTO call_recordings (call_session_id, twilio_recording_sid, source_url, duration_seconds, started_at, channels)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (twilio_recording_sid) DO UPDATE
          SET source_url = EXCLUDED.source_url,
              duration_seconds = COALESCE(EXCLUDED.duration_seconds, call_recordings.duration_seconds),
              started_at = COALESCE(EXCLUDED.started_at, call_recordings.started_at),
              channels = COALESCE(EXCLUDED.channels, call_recordings.channels),
              updated_at = now()`,
      [p.callSessionId, p.sid, p.sourceUrl, p.durationSeconds, p.startedAt ?? null, p.channels ?? null],
    );
  }

  async getBySid(db: Db, sid: string): Promise<RecordingRow | null> {
    const { rows } = await db.query(`SELECT * FROM call_recordings WHERE twilio_recording_sid = $1`, [sid]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  async getById(db: Db, id: string): Promise<RecordingRow | null> {
    const { rows } = await db.query(`SELECT * FROM call_recordings WHERE id = $1`, [id]);
    return rows[0] ? toRow(rows[0]) : null;
  }

  /** The call's recording to play: the stored one if any, else the newest. */
  async latestForSession(db: Db, callSessionId: string): Promise<RecordingRow | null> {
    const { rows } = await db.query(
      `SELECT * FROM call_recordings WHERE call_session_id = $1
        ORDER BY (status = 'stored') DESC, created_at DESC LIMIT 1`,
      [callSessionId],
    );
    return rows[0] ? toRow(rows[0]) : null;
  }

  async markStored(db: Db, id: string, p: { bucket: string; key: string; contentType: string; sizeBytes?: number | null }): Promise<void> {
    await db.query(
      `UPDATE call_recordings SET status = 'stored', s3_bucket = $2, s3_key = $3, content_type = $4, size_bytes = $5,
              stored_at = now(), error_message = NULL, attempts = attempts + 1, updated_at = now() WHERE id = $1`,
      [id, p.bucket, p.key, p.contentType, p.sizeBytes ?? null],
    );
  }

  async markAttemptFailed(db: Db, id: string, error: string, final: boolean): Promise<void> {
    await db.query(
      `UPDATE call_recordings SET status = CASE WHEN status = 'stored' THEN status ELSE $2 END, error_message = $3,
              attempts = attempts + 1, updated_at = now() WHERE id = $1`,
      [id, final ? 'failed' : 'pending', error.slice(0, 1000)],
    );
  }
}
