import { TestWorkflowEnvironment } from '@temporalio/testing';
import { DefaultLogger, Runtime, Worker } from '@temporalio/worker';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PostCallActivities, PostCallResult } from '../../src/modules/orchestration/temporal/post-call.shared.js';
import { NonRetryableError, RetryableError } from '../../src/shared/errors.js';

/** Post-call workflows on Temporal's time-skipping server: real retry policies, minutes of backoff in milliseconds. */
const workflowsPath = fileURLToPath(new URL('../../src/modules/orchestration/temporal/workflows.ts', import.meta.url));
const run = process.env.SKIP_TEMPORAL_TESTS ? describe.skip : describe;

function fakes(o: { archive?: (n: number) => Promise<{ status: string; key: string | null }>; analyze?: (n: number) => Promise<{ status: string; reason?: string }> }) {
  const calls: string[] = [];
  let archives = 0;
  let analyses = 0;
  const acts: PostCallActivities = {
    async archiveRecording() { calls.push('archive'); return o.archive!(++archives); },
    async markRecordingFailed(p) { calls.push(`recordingFailed:${p.reason}`); },
    async analyzeCall() { calls.push('analyze'); return o.analyze!(++analyses); },
    async markInsightsFailed(p) { calls.push(`insightsFailed:${p.reason}`); },
  };
  return { acts, calls };
}

run('post-call workflows (Temporal time-skipping)', () => {
  let env: TestWorkflowEnvironment;
  beforeAll(async () => {
    Runtime.install({ logger: new DefaultLogger('WARN') });
    env = await TestWorkflowEnvironment.createTimeSkipping();
  }, 120_000);
  afterAll(async () => env?.teardown());

  async function exec(type: 'archiveRecordingWorkflow' | 'callInsightsWorkflow', acts: PostCallActivities, arg: unknown): Promise<PostCallResult> {
    const taskQueue = `t-${Math.random().toString(36).slice(2)}`;
    const worker = await Worker.create({ connection: env.nativeConnection, taskQueue, workflowsPath, activities: acts });
    return worker.runUntil(env.client.workflow.execute(type, { taskQueue, workflowId: `wf-${taskQueue}`, args: [arg] }) as Promise<PostCallResult>);
  }

  it('archive: retries while Twilio media is not ready, then stores', async () => {
    const { acts, calls } = fakes({
      archive: async (n) => {
        if (n < 3) throw new RetryableError('recording media not ready yet');
        return { status: 'stored', key: 'recordings/s1/RE1.wav' };
      },
    });
    const r = await exec('archiveRecordingWorkflow', acts, { recordingSid: 'RE1', callSessionId: 's1' });
    expect(r).toEqual({ status: 'stored', detail: 'recordings/s1/RE1.wav' });
    expect(calls).toEqual(['archive', 'archive', 'archive']);
  });

  it('archive: a permanent error is not retried and is recorded as failed', async () => {
    const { acts, calls } = fakes({ archive: async () => { throw new NonRetryableError('twilio responded 403'); } });
    const r = await exec('archiveRecordingWorkflow', acts, { recordingSid: 'RE2', callSessionId: 's1' });
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('twilio responded 403');
    expect(calls).toEqual(['archive', expect.stringMatching(/^recordingFailed:NonRetryableError: twilio responded 403/)]);
  });

  it('insights: transient model errors retry; exhausting retries records the failure', async () => {
    const { acts, calls } = fakes({ analyze: async () => { throw new RetryableError('ThrottlingException'); } });
    const r = await exec('callInsightsWorkflow', acts, { callSessionId: 's1', force: false });
    expect(r.status).toBe('failed');
    expect(calls.filter((c) => c === 'analyze')).toHaveLength(5); // maximumAttempts
    expect(calls.at(-1)).toMatch(/^insightsFailed:/);
  });

  it('insights: completes, and waits out a not-yet-finalized race', async () => {
    const { acts, calls } = fakes({ analyze: async (n) => (n === 1 ? { status: 'not_finalized' } : { status: 'completed' }) });
    expect(await exec('callInsightsWorkflow', acts, { callSessionId: 's1', force: true })).toEqual({ status: 'completed', detail: null });
    expect(calls).toEqual(['analyze', 'analyze']);
  });
});
