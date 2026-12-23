/**
 * Post-call workflows (deterministic sandbox: every side effect is an activity).
 *
 *   recording callback ──► archiveRecordingWorkflow: Twilio ──► S3/MinIO   (retries for ~1 h: Twilio media can lag)
 *   call finalized     ──► callInsightsWorkflow:     transcript ──► Claude ──► validated insights
 *
 * Retries live here, not in the services: Temporal keeps the attempt count across worker restarts and deploys.
 */
import { ActivityFailure, ApplicationFailure, proxyActivities, sleep } from '@temporalio/workflow';
import type { ArchiveRecordingInput, CallInsightsInput, PostCallActivities, PostCallResult } from './post-call.shared.js';

const NON_RETRYABLE = ['NonRetryableError'];

const archiving = proxyActivities<Pick<PostCallActivities, 'archiveRecording'>>({
  startToCloseTimeout: '5 minutes', // streams the whole file Twilio -> bucket
  retry: { initialInterval: '10 seconds', backoffCoefficient: 2, maximumInterval: '10 minutes', maximumAttempts: 10, nonRetryableErrorTypes: NON_RETRYABLE },
});
const analysing = proxyActivities<Pick<PostCallActivities, 'analyzeCall'>>({
  startToCloseTimeout: '3 minutes',
  retry: { initialInterval: '15 seconds', backoffCoefficient: 2, maximumInterval: '5 minutes', maximumAttempts: 5, nonRetryableErrorTypes: NON_RETRYABLE },
});
const bookkeeping = proxyActivities<Pick<PostCallActivities, 'markRecordingFailed' | 'markInsightsFailed'>>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumAttempts: 10 },
});

const reason = (err: unknown): string => {
  const cause = err instanceof ActivityFailure ? err.cause : err;
  if (cause instanceof ApplicationFailure) return `${cause.type ?? 'error'}: ${cause.message}`;
  return (cause as Error)?.message ?? String(cause);
};

export async function archiveRecordingWorkflow(input: ArchiveRecordingInput): Promise<PostCallResult> {
  try {
    const r = await archiving.archiveRecording({ recordingSid: input.recordingSid });
    return { status: r.status, detail: r.key };
  } catch (err) {
    const why = reason(err);
    await bookkeeping.markRecordingFailed({ recordingSid: input.recordingSid, reason: why });
    return { status: 'failed', detail: why };
  }
}

export async function callInsightsWorkflow(input: CallInsightsInput): Promise<PostCallResult> {
  try {
    // The finalizer starts this right after commit, so "not finalized" is only a race with a replica: wait briefly.
    for (let i = 0; i < 6; i++) {
      const r = await analysing.analyzeCall({ callSessionId: input.callSessionId, force: input.force });
      if (r.status !== 'not_finalized') return { status: r.status, detail: r.reason ?? null };
      await sleep('20 seconds');
    }
    return { status: 'not_finalized' };
  } catch (err) {
    const why = reason(err);
    await bookkeeping.markInsightsFailed({ callSessionId: input.callSessionId, reason: why });
    return { status: 'failed', detail: why };
  }
}
