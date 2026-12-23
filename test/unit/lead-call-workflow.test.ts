import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  callFinalizedSignal, stateQuery, stopSignal,
  type LeadCallActivities, type LeadCallResult, type Placement, type Plan, type QueueOutcome,
} from '../../src/modules/orchestration/temporal/shared.js';

/**
 * Workflow logic against Temporal's time-skipping test server: hours of durable sleep run in milliseconds.
 * Activities are scripted fakes, so this tests orchestration decisions only (the DB side is covered elsewhere).
 */
const workflowsPath = fileURLToPath(new URL('../../src/modules/orchestration/temporal/workflows.ts', import.meta.url));
const run = process.env.SKIP_TEMPORAL_TESTS ? describe.skip : describe;

function script(s: { plans: Plan[]; placements?: Placement[]; outcomes?: QueueOutcome[] }) {
  const calls: string[] = [];
  const acts: LeadCallActivities = {
    async planAttempt() { calls.push('plan'); return s.plans.shift() ?? { action: 'stop', status: 'completed', reason: 'script_end' }; },
    async dial() { calls.push('dial'); return s.placements!.shift()!; },
    async resolveStuckCall() { calls.push('resolve'); },
    async readOutcome() { calls.push('read'); return s.outcomes!.shift()!; },
    async closeItem(p) { calls.push(`close:${p.reason ?? ''}`); },
  };
  return { acts, calls };
}
const outcome = (status: string, lastOutcome: string | null, attempts = 1): QueueOutcome => ({ status, lastOutcome, attempts, nextAttemptAt: new Date().toISOString() });

run('leadCallWorkflow (Temporal time-skipping)', () => {
  let env: TestWorkflowEnvironment;
  beforeAll(async () => {
    Runtime.install({ logger: new DefaultLogger('WARN') });
    env = await TestWorkflowEnvironment.createTimeSkipping();
  }, 120_000);
  afterAll(async () => env?.teardown());

  async function exec(acts: LeadCallActivities, manual: boolean, during?: (h: any) => Promise<void>) {
    const taskQueue = `t-${Math.random().toString(36).slice(2)}`;
    const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities: acts });
    return worker.runUntil(async () => {
      const h = await env.client.workflow.start('leadCallWorkflow', { taskQueue, workflowId: `wf-${taskQueue}`, args: [{ queueItemId: 'q1', manual }] });
      if (during) await during(h);
      return { result: (await h.result()) as LeadCallResult, state: await h.query(stateQuery) };
    });
  }

  it('dials, waits for the finalized signal, completes with the outcome', async () => {
    const { acts, calls } = script({
      plans: [{ action: 'dial', awaitTimeoutSeconds: 600 }],
      placements: [{ status: 'placed', callSessionId: 's1' }],
      outcomes: [outcome('completed', 'transferred')],
    });
    const { result, state } = await exec(acts, false, async (h) => {
      await new Promise((r) => setTimeout(r, 300));
      await h.signal(callFinalizedSignal, { callSessionId: 's1' });
    });
    expect(result).toEqual({ status: 'completed', outcome: 'transferred', callSessionId: 's1' });
    expect(calls).toEqual(['plan', 'dial', 'read']); // no resolve: the signal woke it up
    expect(state.attempts).toMatchObject([{ attempt: 1, callSessionId: 's1', placement: 'placed', outcome: 'transferred' }]);
  });

  it('sleeps through the calling window and the retry backoff (durable timers), then succeeds', async () => {
    const later = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();
    const { acts, calls } = script({
      plans: [
        { action: 'wait', until: later(10), reason: 'outside_calling_window' },
        { action: 'dial', awaitTimeoutSeconds: 600 },
        { action: 'wait', until: later(24), reason: 'not_due_yet' }, // backoff after no-answer
        { action: 'dial', awaitTimeoutSeconds: 600 },
      ],
      placements: [{ status: 'placed', callSessionId: 's1' }, { status: 'placed', callSessionId: 's2' }],
      outcomes: [outcome('pending', 'no_answer', 1), outcome('completed', 'call_completed', 2)],
    });
    // No signals: the per-call deadline elapses (time-skipped) and the workflow settles each call itself.
    const { result, state } = await exec(acts, false);
    expect(result).toMatchObject({ status: 'completed', outcome: 'call_completed', callSessionId: 's2' });
    expect(calls).toEqual(['plan', 'plan', 'dial', 'resolve', 'read', 'plan', 'plan', 'dial', 'resolve', 'read']);
    expect(state.attempts.map((a: { outcome: string | null }) => a.outcome)).toEqual(['no_answer', 'call_completed']);
  });

  it('manual "call now" never waits for a window and never retries later', async () => {
    const blocked = script({ plans: [{ action: 'wait', until: new Date(Date.now() + 3_600_000).toISOString(), reason: 'outside_calling_window' }] });
    expect((await exec(blocked.acts, true)).result).toMatchObject({ status: 'not_placed', outcome: 'outside_calling_window' });
    expect(blocked.calls).toEqual(['plan', 'close:manual_dial_outside_calling_window']);

    const noAnswer = script({
      plans: [{ action: 'dial', awaitTimeoutSeconds: 600 }],
      placements: [{ status: 'placed', callSessionId: 's9' }],
      outcomes: [outcome('pending', 'no_answer')],
    });
    const { result } = await exec(noAnswer.acts, true, async (h) => h.signal(callFinalizedSignal, { callSessionId: 's9' }));
    expect(result).toMatchObject({ status: 'completed', outcome: 'no_answer' });
    expect(noAnswer.calls).toEqual(['plan', 'dial', 'read', 'close:']);
  });

  it('an operator stop interrupts a long wait and closes the item', async () => {
    const { acts, calls } = script({ plans: [{ action: 'wait', until: new Date(Date.now() + 48 * 3_600_000).toISOString(), reason: 'outside_calling_window' }] });
    const { result } = await exec(acts, false, async (h) => {
      await new Promise((r) => setTimeout(r, 300));
      await h.signal(stopSignal, { reason: 'customer asked' });
    });
    expect(result).toMatchObject({ status: 'stopped', outcome: 'customer asked' });
    expect(calls).toEqual(['plan', 'close:customer asked']);
  });

  it('provider refusal (failed placement) reads the retry decision without waiting on a call', async () => {
    const { acts, calls } = script({
      plans: [{ action: 'dial', awaitTimeoutSeconds: 600 }],
      placements: [{ status: 'failed', callSessionId: 's1', reason: 'twilio 21215' }],
      outcomes: [outcome('exhausted', 'failed', 3)],
    });
    expect((await exec(acts, false)).result).toMatchObject({ status: 'exhausted', outcome: 'failed' });
    expect(calls).toEqual(['plan', 'dial', 'read']);
  });
});
