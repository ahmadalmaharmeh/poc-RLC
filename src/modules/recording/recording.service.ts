import { recordingJobSchema } from '../../infra/queue/jobs.js';
import { NonRetryableError } from '../../shared/errors.js';
import type { RecordingArchiver } from './recording-archiver.js';

const MAX_ATTEMPTS = 5;

/**
 * Legacy SQS adapter (POST_CALL_ENABLED path): turns a queue message into one archive attempt.
 * The Temporal path calls RecordingArchiver directly; both share the same idempotent implementation.
 */
export class RecordingService {
  constructor(private readonly archiver: RecordingArchiver) {}

  async handleMessage(body: string, receiveCount: number): Promise<void> {
    const job = recordingJobSchema.parse(JSON.parse(body));
    try {
      await this.archiver.archive(job.recordingSid);
    } catch (err) {
      if (err instanceof NonRetryableError || receiveCount >= MAX_ATTEMPTS) {
        await this.archiver.markFailed(job.recordingSid, (err as Error).message);
        return;
      }
      throw err;
    }
  }
}
