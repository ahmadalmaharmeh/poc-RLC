import { NonRetryableError } from '../../../shared/errors.js';
import type { InsightsService } from '../../insights/insights.service.js';
import type { RecordingArchiver } from '../../recording/recording-archiver.js';
import type { PostCallActivities } from './post-call.shared.js';

export interface PostCallActivityDeps {
  /** null when RECORDING_ENABLED=false on this worker. */
  archiver: RecordingArchiver | null;
  /** null when CALL_INSIGHTS_ENABLED=false on this worker. */
  insights: InsightsService | null;
}

/** Thin adapters: the services hold the logic and are idempotent, so Temporal may retry any of these safely. */
export function createPostCallActivities(d: PostCallActivityDeps): PostCallActivities {
  const need = <T>(x: T | null, what: string): T => {
    if (!x) throw new NonRetryableError(`${what} is disabled on this worker`);
    return x;
  };
  return {
    async archiveRecording({ recordingSid }) {
      const r = await need(d.archiver, 'recording (RECORDING_ENABLED)').archive(recordingSid);
      return { status: r.status, key: r.key };
    },
    async markRecordingFailed({ recordingSid, reason }) {
      await d.archiver?.markFailed(recordingSid, reason);
    },
    async analyzeCall({ callSessionId, force }) {
      const r = await need(d.insights, 'call insights (CALL_INSIGHTS_ENABLED)').analyze(callSessionId, { force });
      return r.status === 'skipped' ? { status: r.status, reason: r.reason } : { status: r.status };
    },
    async markInsightsFailed({ callSessionId, reason }) {
      await d.insights?.markFailed(callSessionId, reason);
    },
  };
}
