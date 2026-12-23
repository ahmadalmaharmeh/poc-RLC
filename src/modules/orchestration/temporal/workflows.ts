/**
 * Durable lifecycle of calling one lead in one campaign. Runs inside Temporal's deterministic sandbox:
 * no I/O here, every side effect is an activity. Timers (calling window, retry backoff) survive restarts and deploys.
 *
 *   plan ──► wait (window / backoff / concurrency) ──► plan ...
 *     └───► dial ──► in call: wait for callFinalized signal (or timeout ► resolve stuck call)
 *                       └──► read outcome ──► retry scheduled? loop : done
 */
import { condition, proxyActivities, setHandler, workflowInfo } from '@temporalio/workflow';
import {
  callFinalizedSignal, stateQuery, stopSignal,
  type LeadCallActivities, type LeadCallInput, type LeadCallResult, type LeadCallState,
} from './shared.js';

const fast = proxyActivities<LeadCallActivities>({
  startToCloseTimeout: '30 seconds',
  retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 10 },
});
/** Dialling is made idempotent by the DB claim, so a retried activity never places a second call. */
const dialling = proxyActivities<Pick<LeadCallActivities, 'dial'>>({
  startToCloseTimeout: '60 seconds',
  retry: { initialInterval: '2 seconds', maximumAttempts: 3 },
});

const MAX_LOOPS = 100; // hard guard against a logic loop; real campaigns end far earlier (maxAttempts)

export async function leadCallWorkflow(input: LeadCallInput): Promise<LeadCallResult> {
  const { queueItemId, manual } = input;
  const owner = `temporal:${workflowInfo().workflowId}`;
  const state: LeadCallState = { phase: 'planning', manual, callSessionId: null, waitingUntil: null, waitReason: null, attempts: [], result: null };
  const finalized = new Set<string>();
  let stopReason: string | null = null;

  setHandler(stateQuery, () => state);
  setHandler(callFinalizedSignal, ({ callSessionId }) => void finalized.add(callSessionId));
  setHandler(stopSignal, ({ reason }) => void (stopReason = reason || 'stopped_by_operator'));

  const finish = (status: string, outcome: string | null): LeadCallResult => {
    state.phase = 'done';
    state.waitingUntil = null;
    state.result = { status, outcome, callSessionId: state.callSessionId };
    return state.result;
  };

  for (let loop = 0; loop < MAX_LOOPS; loop++) {
    if (stopReason) {
      await fast.closeItem({ queueItemId, reason: stopReason });
      return finish('stopped', stopReason);
    }

    state.phase = 'planning';
    const plan = await fast.planAttempt({ queueItemId, manual });

    if (plan.action === 'stop') return finish(plan.status, plan.reason);

    if (plan.action === 'wait') {
      if (manual) {
        // "Call now" means now: a blocked manual dial is dropped, never turned into a surprise call later.
        await fast.closeItem({ queueItemId, reason: `manual_dial_${plan.reason}` });
        return finish('not_placed', plan.reason);
      }
      state.phase = 'waiting';
      state.waitingUntil = plan.until;
      state.waitReason = plan.reason;
      const ms = Math.max(1000, Date.parse(plan.until) - Date.now()); // Date.now() is deterministic in workflows
      await condition(() => stopReason !== null, ms); // durable sleep that an operator stop can interrupt
      state.waitingUntil = null;
      state.waitReason = null;
      continue;
    }

    let sessionId: string | null = null;
    const awaitSeconds = plan.awaitTimeoutSeconds;
    if (plan.action === 'await') {
      sessionId = plan.callSessionId; // recovering an attempt that was already in progress
    } else {
      state.phase = 'dialling';
      const placement = await dialling.dial({ queueItemId, owner });
      state.attempts.push({
        attempt: state.attempts.length + 1,
        callSessionId: 'callSessionId' in placement ? placement.callSessionId : null,
        placement: placement.status,
        outcome: placement.status === 'placed' ? null : placement.reason,
        at: new Date().toISOString(),
      });
      if (placement.status === 'placed') sessionId = placement.callSessionId;
      else if (placement.status === 'cancelled') return finish('cancelled', placement.reason);
      else if (placement.status === 'skipped') return finish('skipped', placement.reason);
      else if (placement.status === 'deferred') {
        if (manual) {
          await fast.closeItem({ queueItemId, reason: `manual_dial_${placement.reason}` });
          return finish('not_placed', placement.reason);
        }
        continue; // the next plan computes how long to wait
      }
      // 'failed': the provider refused the call; it is already finalized -> read the retry decision below.
      if (placement.status === 'failed') state.callSessionId = placement.callSessionId;
    }

    if (sessionId) {
      state.phase = 'in_call';
      state.callSessionId = sessionId;
      const id = sessionId;
      const signalled = await condition(() => finalized.has(id), awaitSeconds * 1000);
      if (!signalled) {
        // No signal in time (webhook lost, API down): settle the call from the database instead of hanging forever.
        state.phase = 'resolving';
        await fast.resolveStuckCall({ callSessionId: id });
      }
    }

    const out = await fast.readOutcome({ queueItemId });
    const last = state.attempts.at(-1);
    if (last && last.outcome === null) last.outcome = out.lastOutcome;

    if (out.status === 'pending') {
      if (manual) {
        await fast.closeItem({ queueItemId, reason: null }); // manual dial: one attempt only, no automatic retry
        return finish('completed', out.lastOutcome);
      }
      continue; // retry scheduled by the campaign policy; the next plan sleeps until nextAttemptAt
    }
    return finish(out.status, out.lastOutcome);
  }
  return finish('manual_review', 'workflow_loop_guard');
}

// Post-call workflows share this worker's sandbox bundle (one task queue).
export { archiveRecordingWorkflow, callInsightsWorkflow } from './post-call.workflows.js';
