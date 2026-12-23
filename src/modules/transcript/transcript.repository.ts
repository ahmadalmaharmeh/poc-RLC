import type { Db } from '../../db/pool.js';
import type { Speaker, TranscriptLine } from '../../domain/types.js';

export class TranscriptRepository {
  /** Idempotent on (call_session_id, sequence_number): replays never duplicate lines. */
  async insert(db: Db, callSessionId: string, line: TranscriptLine & { stage: string }): Promise<void> {
    await db.query(
      `INSERT INTO call_transcripts (call_session_id, sequence_number, speaker, message, generation_stage, occurred_at_utc)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (call_session_id, sequence_number) DO NOTHING`,
      [callSessionId, line.sequence, line.speaker, line.text, line.stage, line.occurredAt],
    );
  }

  /** Replace a line's text/stage (a FINAL copy arriving for a line already stored as SPECULATIVE). */
  async update(db: Db, callSessionId: string, sequence: number, p: { text: string; stage: string }): Promise<void> {
    await db.query(
      `UPDATE call_transcripts SET message = $3, generation_stage = $4 WHERE call_session_id = $1 AND sequence_number = $2`,
      [callSessionId, sequence, p.text, p.stage],
    );
  }

  async list(db: Db, callSessionId: string): Promise<TranscriptLine[]> {
    const { rows } = await db.query<{ sequence_number: number; speaker: Speaker; message: string; occurred_at_utc: Date }>(
      `SELECT sequence_number, speaker, message, occurred_at_utc FROM call_transcripts
        WHERE call_session_id = $1 ORDER BY sequence_number`,
      [callSessionId],
    );
    return rows.map((r) => ({ sequence: r.sequence_number, speaker: r.speaker, text: r.message, occurredAt: r.occurred_at_utc }));
  }

  async count(db: Db, callSessionId: string): Promise<number> {
    const { rows } = await db.query<{ n: string }>('SELECT count(*) AS n FROM call_transcripts WHERE call_session_id = $1', [callSessionId]);
    return Number(rows[0]!.n);
  }
}
