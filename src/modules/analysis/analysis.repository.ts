import type { Db } from '../../db/pool.js';
import type { ValidationFlag } from './semantic-validator.js';

export const ANALYSIS_VERSION = 1;

export class AnalysisRepository {
  async createPending(db: Db, callSessionId: string, version = ANALYSIS_VERSION): Promise<boolean> {
    const res = await db.query(
      `INSERT INTO call_analysis (call_session_id, analysis_version) VALUES ($1, $2) ON CONFLICT DO NOTHING`,
      [callSessionId, version],
    );
    return (res.rowCount ?? 0) > 0;
  }

  async markEnqueued(db: Db, callSessionId: string, version: number): Promise<void> {
    await db.query(`UPDATE call_analysis SET enqueued_at = now() WHERE call_session_id = $1 AND analysis_version = $2`, [
      callSessionId,
      version,
    ]);
  }

  /** Outbox sweep: pending jobs that were never published (crash between commit and publish) or whose message was lost. */
  async findUnpublished(db: Db, olderThanSeconds: number, limit = 50): Promise<{ callSessionId: string; version: number }[]> {
    const { rows } = await db.query<{ call_session_id: string; analysis_version: number }>(
      `SELECT call_session_id, analysis_version FROM call_analysis
        WHERE processing_status IN ('pending', 'retrying')
          AND (enqueued_at IS NULL OR enqueued_at < now() - make_interval(secs => $1))
        ORDER BY created_at LIMIT $2`,
      [olderThanSeconds, limit],
    );
    return rows.map((r) => ({ callSessionId: r.call_session_id, version: r.analysis_version }));
  }

  /**
   * Conditional state transition = the idempotency gate. Exactly one worker wins pending|retrying -> processing;
   * a `processing` row is only re-acquired after its lease went stale (crashed worker).
   */
  async acquire(
    db: Db,
    callSessionId: string,
    version: number,
    staleSeconds: number,
  ): Promise<{ id: string; attempts: number } | null> {
    const { rows } = await db.query<{ id: string; attempts: number }>(
      `UPDATE call_analysis
          SET processing_status = 'processing', attempts = attempts + 1, started_at = now()
        WHERE call_session_id = $1 AND analysis_version = $2
          AND (processing_status IN ('pending', 'retrying')
               OR (processing_status = 'processing' AND started_at < now() - make_interval(secs => $3)))
        RETURNING id, attempts`,
      [callSessionId, version, staleSeconds],
    );
    return rows[0] ?? null;
  }

  async getStatus(db: Db, callSessionId: string, version: number): Promise<string | null> {
    const { rows } = await db.query<{ processing_status: string }>(
      `SELECT processing_status FROM call_analysis WHERE call_session_id = $1 AND analysis_version = $2`,
      [callSessionId, version],
    );
    return rows[0]?.processing_status ?? null;
  }

  async complete(
    db: Db,
    id: string,
    p: { modelId: string; promptVersion: string; analysisJson: unknown; flags: ValidationFlag[] },
  ): Promise<void> {
    await db.query(
      `UPDATE call_analysis
          SET processing_status = 'completed', model_id = $2, prompt_version = $3, analysis_json = $4,
              validation_flags = $5, error_message = NULL, analyzed_at = now()
        WHERE id = $1`,
      [id, p.modelId, p.promptVersion, JSON.stringify(p.analysisJson), JSON.stringify(p.flags)],
    );
  }

  async markRetrying(db: Db, id: string, error: string): Promise<void> {
    await db.query(`UPDATE call_analysis SET processing_status = 'retrying', error_message = $2 WHERE id = $1`, [id, error.slice(0, 1000)]);
  }

  async markFailed(db: Db, id: string, error: string): Promise<void> {
    await db.query(`UPDATE call_analysis SET processing_status = 'failed', error_message = $2 WHERE id = $1`, [id, error.slice(0, 1000)]);
  }
}
