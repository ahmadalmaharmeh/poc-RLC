import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config/env.js';
import { buildContainer, type Container } from '../../src/container.js';
import { migrate } from '../../src/db/migrate.js';
import { startTemporalWorker } from '../../src/modules/orchestration/temporal/temporal-worker.js';
import type { TemporalOrchestrator } from '../../src/modules/orchestration/temporal/temporal.orchestrator.js';
import type { TelephonyProvider } from '../../src/modules/telephony/telephony.js';
import { createLogger } from '../../src/shared/logger.js';

/**
 * Full orchestration against a REAL Temporal server + Postgres: real workflow, real activities, real DB claims,
 * real finalizer -> signal path. Only Twilio is faked. Needs: TEST_DATABASE_URL and TEMPORAL_TEST_ADDRESS (e.g. localhost:7233).
 */
const dbUrl = process.env.TEST_DATABASE_URL;
const temporalAddress = process.env.TEMPORAL_TEST_ADDRESS;
const d = dbUrl && temporalAddress ? describe : describe.skip;

d('Temporal orchestration end-to-end (Temporal server + Postgres)', () => {
  let c: Container;
  let worker: { stop(): Promise<void> };
  const placed: string[] = [];
  const telephony: TelephonyProvider = {
    async placeCall(p) {
      placed.push(p.to);
      return `CA${Date.now()}${placed.length}`.padEnd(34, '0');
    },
    async hangup() {},
    async transfer() {},
  };
  const taskQueue = `rlc-e2e-${Date.now()}`;

  beforeAll(async () => {
    const cfg = loadConfig({
      DATABASE_URL: dbUrl!, PUBLIC_BASE_URL: 'https://example.test', TWILIO_ACCOUNT_SID: 'AC1', TWILIO_AUTH_TOKEN: 'x', TWILIO_API_KEY_SID: 'SK1',
      TWILIO_API_KEY_SECRET: 'x', TWILIO_FROM_NUMBER: '+15005550006', STREAM_TOKEN_SECRET: '0123456789abcdef', ADMIN_API_KEY: 'k'.repeat(32),
      ORCHESTRATOR: 'temporal', TEMPORAL_ADDRESS: temporalAddress!, TEMPORAL_TASK_QUEUE: taskQueue, LOG_LEVEL: 'fatal', FINALIZE_GRACE_SECONDS: '1',
    });
    c = buildContainer(cfg, { telephony, logger: createLogger('fatal', 'test') });
    await c.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(c.pool);
    worker = await startTemporalWorker(
      { address: temporalAddress!, namespace: 'default', taskQueue, reconcileIntervalMs: 3_600_000 },
      { pool: c.pool, queue: c.queue, leads: c.leads, sessions: c.sessions, dispatcher: c.dispatcher, statusService: c.statusService,
        finalizer: c.finalizer, logger: c.logger, graceSeconds: 1, orchestrator: c.orchestrator, archiver: c.archiver, insights: c.insights },
    );
  }, 120_000);
  afterAll(async () => {
    await worker?.stop();
    await c?.orchestrator.close();
    await c?.pool.end();
  });

  const one = async <T>(sql: string, args: unknown[] = []) => (await c.pool.query(sql, args)).rows[0] as T;
  const waitFor = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 20_000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('timed out waiting');
      await new Promise((r) => setTimeout(r, 150));
    }
  };
  async function fixture(phone: string, policy: Record<string, unknown>) {
    const ap = await one<{ id: string }>(`INSERT INTO agent_profiles DEFAULT VALUES RETURNING id`, []);
    const p = await one<{ id: string }>(
      `INSERT INTO agent_profile_versions (profile_id, name, version, gender, voice_id, system_prompt) VALUES ($1, 'Adam', 1, 'male', 'matthew', 'Calm and brief.') RETURNING id`, [ap.id]);
    const b = await one<{ id: string }>(`INSERT INTO call_batches (name, created_by, agent_profile_version_id, policy_json) VALUES ('e2e', 'test', $1, $2) RETURNING id`, [p.id, JSON.stringify(policy)]);
    const l = await one<{ id: string }>(
      `INSERT INTO leads (first_name, full_name, phone_e164, rejection_code, rejection_reason) VALUES ('Sam', 'Sam', $1, 'X', 'r') RETURNING id`, [phone]);
    return { campaignId: b.id, leadId: l.id };
  }
  /** What Twilio + the media stream would do when a call ends. */
  async function endCall(callSessionId: string, status: 'completed' | 'no_answer', withConversation: boolean) {
    const s = (await c.sessions.getById(c.pool, callSessionId))!;
    if (status === 'completed') await c.statusService.apply({ callSessionId, callSid: s.twilioCallSid!, status: 'in_progress', eventKey: null });
    if (withConversation) {
      await c.transcripts.insert(c.pool, callSessionId, { sequence: 1, speaker: 'USER', text: 'yes this is Sam', occurredAt: new Date(), stage: 'FINAL' });
    }
    await c.statusService.apply({ callSessionId, callSid: s.twilioCallSid!, status, eventKey: null });
  }

  it('call now: workflow dials once, is woken by the finalizer signal, completes; a second call-now is refused', async () => {
    const { campaignId, leadId } = await fixture('+15005550101', { callingWindow: { startHour: 0, endHour: 24 } });
    const r = await c.orchestrator.callNow({ campaignId, leadId });
    expect(r).toMatchObject({ status: 'placed', workflowId: expect.stringMatching(/^lead-call-/) });
    if (r.status !== 'placed') return;
    expect(placed).toContain('+15005550101');
    expect(await c.orchestrator.callNow({ campaignId, leadId })).toMatchObject({ status: 'busy' });

    await endCall(r.callSessionId, 'completed', true);
    const view = await waitFor(async () => {
      const v = await c.orchestrator.describe(r.queueItemId);
      return v?.status === 'COMPLETED' ? v : null;
    });
    expect(view.state).toMatchObject({ phase: 'done', result: { status: 'completed', outcome: 'call_completed', callSessionId: r.callSessionId } });
    expect(view.uiUrl).toContain(`/workflows/lead-call-${r.queueItemId}`);
    expect(await one(`SELECT status, last_outcome FROM call_queue_items WHERE id = $1`, [r.queueItemId])).toEqual({ status: 'completed', last_outcome: 'call_completed' });
  });

  it('batch path: no answer -> durable backoff -> second attempt -> completed (exactly two dials)', async () => {
    const phone = '+15005550102';
    const { campaignId, leadId } = await fixture(phone, { callingWindow: { startHour: 0, endHour: 24 }, maxAttempts: 3, retryBackoffMinutes: [0.01] });
    const item = (await c.queue.upsertPending(c.pool, campaignId, leadId))!;
    expect(await c.orchestrator.schedule([item.id, item.id])).toEqual({ started: 1, alreadyRunning: 1 }); // no double workflow

    const first = await waitFor(() => c.queue.latestSessionId(c.pool, item.id));
    await waitFor(async () => (await c.sessions.getById(c.pool, first))?.twilioCallSid);
    await endCall(first, 'no_answer', false);

    const second = await waitFor(async () => {
      const id = await c.queue.latestSessionId(c.pool, item.id);
      return id && id !== first ? id : null;
    });
    await waitFor(async () => (await c.sessions.getById(c.pool, second))?.twilioCallSid);
    await endCall(second, 'completed', true);

    const view = await waitFor(async () => {
      const v = await (c.orchestrator as TemporalOrchestrator).describe(item.id);
      return v?.status === 'COMPLETED' ? v : null;
    });
    expect(placed.filter((p) => p === phone)).toHaveLength(2);
    expect((view.state as { attempts: { outcome: string }[] }).attempts.map((a) => a.outcome)).toEqual(['no_answer', 'call_completed']);
  });

  it('operator stop ends a workflow that is waiting for its next attempt', async () => {
    const { campaignId, leadId } = await fixture('+15005550103', { callingWindow: { startHour: 0, endHour: 24 } });
    const item = (await c.queue.upsertPending(c.pool, campaignId, leadId))!;
    await c.pool.query(`UPDATE call_queue_items SET next_attempt_at_utc = now() + interval '2 days' WHERE id = $1`, [item.id]);
    await c.orchestrator.schedule([item.id]);
    await waitFor(async () => ((await c.orchestrator.describe(item.id))?.state as { phase?: string } | null)?.phase === 'waiting');
    expect(await c.orchestrator.stop(item.id, 'customer asked')).toBe(true);
    const view = await waitFor(async () => {
      const v = await c.orchestrator.describe(item.id);
      return v?.status === 'COMPLETED' ? v : null;
    });
    expect(view.state).toMatchObject({ result: { status: 'stopped', outcome: 'customer asked' } });
    expect(await one(`SELECT status, last_outcome FROM call_queue_items WHERE id = $1`, [item.id])).toEqual({ status: 'cancelled', last_outcome: 'customer asked' });
  });
});
