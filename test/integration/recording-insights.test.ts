import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createFixture } from '../../scripts/lib/pipeline.js';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { buildContainer, type Container } from '../../src/container.js';
import { migrate } from '../../src/db/migrate.js';
import { MemoryObjectStore } from '../../src/infra/storage/object-store.js';
import { MockInsightsAnalyzer, type InsightsAnalyzer } from '../../src/modules/insights/insights-analyzer.js';
import type { PostCallPipeline } from '../../src/modules/orchestration/post-call.pipeline.js';
import { RecordingArchiver } from '../../src/modules/recording/recording-archiver.js';
import { NonRetryableError, RetryableError } from '../../src/shared/errors.js';
import { createLogger } from '../../src/shared/logger.js';

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const KEY = 'test-admin-key-0123456789abcdef';

const CALL: ['USER' | 'ASSISTANT', string][] = [
  ['ASSISTANT', 'Hi Sam, this is Adam about your application.'],
  ['USER', 'Yes, my monthly income is now 1800 dollars a month'],
  ['ASSISTANT', 'Thanks. Can you send proof of income?'],
  ['USER', 'Sure, I can send my salary certificate tomorrow'],
];

/** Records what the pipeline was asked to do (the real ones start Temporal workflows / background tasks). */
function spyPipeline() {
  const events: string[] = [];
  const p: PostCallPipeline = {
    recordingEnabled: true, insightsEnabled: true,
    async recordingCompleted(e) { events.push(`recording:${e.recordingSid}`); },
    async callFinalized(e) { events.push(`finalized:${e.callSessionId}`); },
    async reanalyze(id) { events.push(`reanalyze:${id}`); return 'started'; },
    async rearchive(e) { events.push(`rearchive:${e.recordingSid}`); return 'started'; },
    async close() {},
  };
  return { p, events };
}

d('call recordings + AI insights (Postgres, real routes)', () => {
  let c: Container;
  let app: FastifyInstance;
  const store = new MemoryObjectStore();
  const spy = spyPipeline();
  let analyzer: InsightsAnalyzer = new MockInsightsAnalyzer();
  const switchable: InsightsAnalyzer = { modelId: 'switchable', promptVersion: 'test.v1', analyze: (i) => analyzer.analyze(i) };

  beforeAll(async () => {
    const cfg = loadConfig({
      DATABASE_URL: url!, PUBLIC_BASE_URL: 'https://example.test', TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'x', TWILIO_API_KEY_SID: 'SK123',
      TWILIO_API_KEY_SECRET: 'x', TWILIO_FROM_NUMBER: '+15005550006', STREAM_TOKEN_SECRET: '0123456789abcdef', ADMIN_API_KEY: KEY, LOG_LEVEL: 'fatal',
      ORCHESTRATOR: 'legacy', RECORDING_ENABLED: 'true', S3_BUCKET: 'rlc-test', CALL_INSIGHTS_ENABLED: 'true', INSIGHTS_PROVIDER: 'mock',
    });
    c = buildContainer(cfg, { logger: createLogger('fatal', 'test'), store, insightsAnalyzer: switchable, postCall: spy.p });
    await c.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(c.pool);
    app = await buildApp(c);
  });
  afterAll(async () => {
    await app?.close();
    await c?.pool.end();
  });
  beforeEach(async () => {
    analyzer = new MockInsightsAnalyzer();
    spy.events.length = 0;
  });

  const api = (method: 'GET' | 'POST', path: string) => app.inject({ method, url: path, headers: { 'x-api-key': KEY } });
  const finalize = (id: string) => c.pool.query(`UPDATE call_sessions SET status = 'completed', ended_at = now(), finalized_at = now(), duration_seconds = 42 WHERE id = $1`, [id]);

  it('archives a Twilio recording into the bucket and plays it back through a signed, range-capable link', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    await finalize(fx.callSessionId);
    await c.recordings.upsertPending(c.pool, {
      callSessionId: fx.callSessionId, sid: 'RE0001', sourceUrl: 'https://api.twilio.test/Recordings/RE0001', durationSeconds: 42,
      startedAt: new Date('2026-12-16T10:00:00Z'), channels: 2,
    });
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/recording`)).json()).toMatchObject({ status: 'pending', playbackUrl: null, channels: 2 });

    const audio = Buffer.from('RIFF....WAVEfmt ' + 'x'.repeat(2000));
    let calls = 0;
    const archiver = new RecordingArchiver({
      pool: c.pool, repo: c.recordings, store, logger: c.logger, twilioApiKeySid: 'SK123', twilioApiKeySecret: 'x',
      fetchImpl: (async (u: string, init: RequestInit) => {
        calls++;
        expect(u).toBe('https://api.twilio.test/Recordings/RE0001.wav');
        expect(String((init.headers as Record<string, string>).Authorization)).toMatch(/^Basic /);
        if (calls === 1) return new Response('not yet', { status: 404 }); // Twilio media lags the callback
        return new Response(audio, { status: 200, headers: { 'content-type': 'audio/x-wav' } });
      }) as unknown as typeof fetch,
    });
    await expect(archiver.archive('RE0001')).rejects.toBeInstanceOf(RetryableError);
    expect((await archiver.archive('RE0001')).status).toBe('stored');
    expect((await archiver.archive('RE0001')).status).toBe('already_stored'); // idempotent: no second download
    expect(calls).toBe(2);
    expect(store.objects.get(`recordings/${fx.callSessionId}/RE0001.wav`)?.data.length).toBe(audio.length);

    const rec = (await api('GET', `/v1/calls/${fx.callSessionId}/recording`)).json();
    expect(rec).toMatchObject({ status: 'stored', sizeBytes: audio.length, attempts: 2, startedAt: '2026-12-16T10:00:00.000Z', error: null });
    expect(rec.playbackUrl).toMatch(/^\/media\/recordings\/[0-9a-f-]+\?exp=\d+&sig=/);

    const full = await app.inject({ method: 'GET', url: rec.playbackUrl });
    expect(full.statusCode).toBe(200);
    expect(full.headers['accept-ranges']).toBe('bytes');
    expect(full.headers['content-disposition']).toMatch(/^inline/);
    expect(full.rawPayload.length).toBe(audio.length);

    const part = await app.inject({ method: 'GET', url: rec.playbackUrl, headers: { range: 'bytes=4-11' } });
    expect(part.statusCode).toBe(206);
    expect(part.headers['content-range']).toBe(`bytes 4-11/${audio.length}`);
    expect(part.body).toBe('....WAVE');
    expect((await app.inject({ method: 'GET', url: rec.playbackUrl, headers: { range: `bytes=${audio.length}-` } })).statusCode).toBe(416);

    const dl = await app.inject({ method: 'GET', url: rec.downloadUrl });
    expect(dl.headers['content-disposition']).toMatch(/^attachment; filename="call-/);

    // The link is the credential: no API key needed, but a tampered or cross-disposition link is refused.
    expect((await app.inject({ method: 'GET', url: rec.playbackUrl.replace('sig=', 'sig=x') })).statusCode).toBe(403);
    expect((await app.inject({ method: 'GET', url: `${rec.playbackUrl}&dl=1` })).statusCode).toBe(403);

    const list = (await api('GET', `/v1/calls?campaignId=${fx.batchId}`)).json();
    expect(list[0]).toMatchObject({ id: fx.callSessionId, recordingStatus: 'stored' });
  });

  it('a recording that keeps failing ends as failed with the reason; the operator can retry it', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    await c.recordings.upsertPending(c.pool, { callSessionId: fx.callSessionId, sid: 'RE0002', sourceUrl: 'https://api.twilio.test/Recordings/RE0002', durationSeconds: 3 });
    await c.archiver!.markFailed('RE0002', 'twilio 503');
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/recording`)).json()).toMatchObject({ status: 'failed', error: 'twilio 503', playbackUrl: null });
    expect((await api('POST', `/v1/calls/${fx.callSessionId}/recording/retry`)).statusCode).toBe(202);
    expect(spy.events).toContain('rearchive:RE0002');
  });

  it('analyses a finalized call: validated insights, evidence checked, score computed, summary in the call list', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    expect(await c.insights!.analyze(fx.callSessionId)).toEqual({ status: 'not_finalized' });
    await finalize(fx.callSessionId);

    const r = await c.insights!.analyze(fx.callSessionId);
    expect(r).toMatchObject({ status: 'completed', overallScore: 4 });
    expect(await c.insights!.analyze(fx.callSessionId)).toEqual({ status: 'already_completed' });

    const body = (await api('GET', `/v1/calls/${fx.callSessionId}/insights`)).json();
    expect(body).toMatchObject({ status: 'completed', modelId: 'switchable', promptVersion: 'test.v1', overallScore: 4, insightsEnabled: true, error: null });
    expect(body.insights.facts[0]).toMatchObject({ label: 'monthly_income', quote: 'Yes, my monthly income is now 1800 dollars a month' });
    expect(body.insights.evidence.verified).toBe(body.insights.evidence.checked);

    const [summary] = (await api('GET', `/v1/calls?campaignId=${fx.batchId}`)).json();
    expect(summary.insights).toMatchObject({ status: 'completed', agentScore: 4 });
    expect(summary.insights.headline).toContain('Sam');
    const [audit] = (await c.pool.query(`SELECT payload FROM audit_events WHERE call_session_id = $1 AND event_type = 'insights.completed'`, [fx.callSessionId])).rows;
    expect(audit.payload).toMatchObject({ modelId: 'switchable', overallScore: 4 });
  });

  it('skips calls with no real conversation instead of paying for an analysis', async () => {
    const fx = await createFixture(c.pool, { transcript: [['ASSISTANT', 'Hello? Is this Sam?'], ['USER', 'uh']] });
    await finalize(fx.callSessionId);
    let called = false;
    analyzer = { modelId: 'x', promptVersion: 'x', async analyze() { called = true; throw new Error('should not be called'); } };
    expect(await c.insights!.analyze(fx.callSessionId)).toEqual({ status: 'skipped', reason: 'no_customer_speech' });
    expect(called).toBe(false);
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/insights`)).json()).toMatchObject({ status: 'skipped', skipReason: 'no_customer_speech' });
  });

  it('rejects model output that breaks the contract (non-retryable) and records the failure', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    await finalize(fx.callSessionId);
    analyzer = { modelId: 'bad', promptVersion: 'x', async analyze() { return { raw: { headline: 'x' }, usage: { inputTokens: 1, outputTokens: 1, latencyMs: 1 } }; } };
    await expect(c.insights!.analyze(fx.callSessionId)).rejects.toBeInstanceOf(NonRetryableError);
    await c.insights!.markFailed(fx.callSessionId, 'schema validation');
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/insights`)).json()).toMatchObject({ status: 'failed', error: 'schema validation', attempts: 1 });

    // Operator re-runs it; the call must be finalized.
    expect((await api('POST', `/v1/calls/${fx.callSessionId}/insights/reanalyze`)).json()).toEqual({ status: 'started' });
    expect(spy.events).toContain(`reanalyze:${fx.callSessionId}`);
  });

  it('the finalizer hands every finalized call to the post-call pipeline', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    await c.sessions.markStreamClosed(c.pool, fx.callSessionId, 'complete');
    await c.pool.query(`UPDATE call_sessions SET status = 'completed', ended_at = now() WHERE id = $1`, [fx.callSessionId]);
    expect(await c.finalizer.tryFinalize(fx.callSessionId)).toBe('finalized');
    expect(spy.events).toContain(`finalized:${fx.callSessionId}`);
  });

  it('not recorded / not analysed calls answer clearly', async () => {
    const fx = await createFixture(c.pool, { transcript: CALL });
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/recording`)).json()).toMatchObject({ status: 'not_recorded', recordingEnabled: true });
    expect((await api('GET', `/v1/calls/${fx.callSessionId}/insights`)).json()).toMatchObject({ status: 'not_analyzed' });
    expect((await api('POST', `/v1/calls/${fx.callSessionId}/insights/reanalyze`)).statusCode).toBe(409); // still in progress
  });
});
