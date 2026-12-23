import { Readable } from 'node:stream';
import { audit } from '../../db/audit.js';
import type { Pool } from '../../db/pool.js';
import type { ObjectStore } from '../../infra/storage/object-store.js';
import { NonRetryableError, RetryableError } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { RecordingRepository } from './recording.repository.js';

export interface RecordingArchiverDeps {
  pool: Pool;
  repo: RecordingRepository;
  store: ObjectStore;
  logger: Logger;
  twilioApiKeySid: string;
  twilioApiKeySecret: string;
  fetchImpl?: typeof fetch;
}

export type ArchiveResult =
  | { status: 'stored'; key: string; sizeBytes: number | null }
  | { status: 'already_stored'; key: string | null };

/** Object key layout: one prefix per call, so a call's artefacts list (and expire) together. */
export const recordingKey = (callSessionId: string, sid: string) => `recordings/${callSessionId}/${sid}.wav`;

/**
 * Copies a finished Twilio recording into our own bucket (S3 / MinIO), so playback and retention never depend on Twilio.
 * Idempotent: a stored recording is a no-op, and re-uploading the same key is harmless (bucket versioning keeps history).
 * Throws RetryableError for conditions that heal on their own (Twilio media lag, 5xx, throttling): the caller retries.
 */
export class RecordingArchiver {
  constructor(private readonly d: RecordingArchiverDeps) {}

  async archive(recordingSid: string): Promise<ArchiveResult> {
    const rec = await this.d.repo.getBySid(this.d.pool, recordingSid);
    if (!rec) throw new NonRetryableError(`unknown recording ${recordingSid}`);
    if (rec.status === 'stored') return { status: 'already_stored', key: rec.key };
    if (!rec.sourceUrl) throw new NonRetryableError('recording has no source url');

    try {
      // WAV is Twilio's lossless original (dual channel: one speaker per channel): the right archival format.
      const { stream, contentType } = await this.download(`${rec.sourceUrl}.wav`);
      const key = recordingKey(rec.callSessionId, rec.sid);
      await this.d.store.put(key, stream, contentType);
      const head = await this.d.store.head(key);
      await this.d.repo.markStored(this.d.pool, rec.id, { bucket: this.d.store.bucket, key, contentType, sizeBytes: head?.size ?? null });
      await audit(this.d.pool, { callSessionId: rec.callSessionId, type: 'recording.stored', payload: { key, sizeBytes: head?.size ?? null } });
      this.d.logger.info({ callSessionId: rec.callSessionId, sid: rec.sid, key }, 'recording archived');
      return { status: 'stored', key, sizeBytes: head?.size ?? null };
    } catch (err) {
      await this.d.repo.markAttemptFailed(this.d.pool, rec.id, (err as Error).message, false);
      throw err;
    }
  }

  /** Called once retries are exhausted. */
  async markFailed(recordingSid: string, reason: string): Promise<void> {
    const rec = await this.d.repo.getBySid(this.d.pool, recordingSid);
    if (!rec || rec.status === 'stored') return;
    await this.d.repo.markAttemptFailed(this.d.pool, rec.id, reason, true);
    await audit(this.d.pool, { callSessionId: rec.callSessionId, type: 'recording.failed', payload: { reason: reason.slice(0, 500) } });
    this.d.logger.error({ callSessionId: rec.callSessionId, sid: rec.sid, reason }, 'recording permanently failed');
  }

  private async download(url: string): Promise<{ stream: Readable; contentType: string }> {
    const auth = Buffer.from(`${this.d.twilioApiKeySid}:${this.d.twilioApiKeySecret}`).toString('base64');
    let res: Response;
    try {
      res = await (this.d.fetchImpl ?? fetch)(url, { headers: { Authorization: `Basic ${auth}` } });
    } catch (err) {
      throw new RetryableError(`twilio download failed: ${(err as Error).message}`, { cause: err });
    }
    if (res.status === 404) throw new RetryableError('recording media not ready yet'); // Twilio can lag the callback
    if (res.status >= 500 || res.status === 429) throw new RetryableError(`twilio ${res.status}`);
    if (!res.ok || !res.body) throw new NonRetryableError(`twilio responded ${res.status}`);
    return { stream: Readable.fromWeb(res.body as never), contentType: res.headers.get('content-type') ?? 'audio/wav' };
  }
}
