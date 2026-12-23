import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config/env.js';
import { buildContainer } from '../../src/container.js';
import { migrate } from '../../src/db/migrate.js';
import type { TelephonyProvider } from '../../src/modules/telephony/telephony.js';
import { createLogger } from '../../src/shared/logger.js';

const url = process.env.TEST_DATABASE_URL;
const d = url ? describe : describe.skip;
const KEY = 'test-admin-key-0123456789abcdef';

/** Records what would have been sent to Twilio. */
function fakeTelephony() {
  const placed: { to: string; from?: string; voiceUrl: string }[] = [];
  const hungUp: string[] = [];
  const t: TelephonyProvider = {
    async placeCall(p) {
      placed.push({ to: p.to, from: p.from, voiceUrl: p.voiceUrl });
      return `CA${String(placed.length).padStart(32, '0')}`;
    },
    async hangup(sid) {
      hungUp.push(sid);
    },
    async transfer() {},
  };
  return { t, placed, hungUp };
}

d('ops API (Fastify + Postgres, real routes)', () => {
  let app: FastifyInstance;
  let close: () => Promise<void>;
  const tel = fakeTelephony();

  beforeAll(async () => {
    const cfg = loadConfig({
      DATABASE_URL: url!, PUBLIC_BASE_URL: 'https://example.test', TWILIO_ACCOUNT_SID: 'AC123', TWILIO_AUTH_TOKEN: 'x', TWILIO_API_KEY_SID: 'SK123',
      TWILIO_API_KEY_SECRET: 'x', TWILIO_FROM_NUMBER: '+15005550006', STREAM_TOKEN_SECRET: '0123456789abcdef', ADMIN_API_KEY: KEY, LOG_LEVEL: 'fatal', ORCHESTRATOR: 'legacy',
    });
    const c = buildContainer(cfg, { telephony: tel.t, logger: createLogger('fatal', 'test') });
    await c.pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(c.pool);
    app = await buildApp(c);
    close = async () => {
      await app.close();
      await c.pool.end();
    };
  });
  afterAll(async () => close?.());

  const call = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown, key: string | null = KEY) =>
    app.inject({ method, url: path, payload: body as never, headers: key ? { 'x-api-key': key } : {} });

  it('serves an OpenAPI document covering the flow, with API-key security', async () => {
    const res = await app.inject({ method: 'GET', url: '/docs/json' });
    expect(res.statusCode).toBe(200);
    const doc = res.json();
    expect(doc.components.securitySchemes.apiKey).toMatchObject({ type: 'apiKey', in: 'header', name: 'x-api-key' });
    for (const p of ['/v1/calls', '/v1/calls/{id}', '/v1/leads', '/v1/campaigns', '/v1/routing/explain', '/v1/knowledge/answer', '/twilio/voice']) {
      expect(Object.keys(doc.paths)).toContain(p);
    }
    expect(Object.keys(doc.paths)).not.toContain('/twilio/media');
    expect(doc.paths['/v1/calls'].post.security).toEqual([{ apiKey: [] }]);
    expect(doc.paths['/v1/leads'].post.requestBody.content['application/json'].schema).toBeDefined();
  });

  it('docs prefill: key for a direct local browser, 404 for anything proxied', async () => {
    const local = await app.inject({ method: 'GET', url: '/docs/prefill', headers: { host: 'localhost:3000' }, remoteAddress: '127.0.0.1' });
    expect(local.json()).toEqual({ apiKey: KEY });
    expect(local.headers['cache-control']).toBe('no-store');
    const viaTunnel = await app.inject({ method: 'GET', url: '/docs/prefill', headers: { host: 'x.trycloudflare.com', 'cf-connecting-ip': '1.2.3.4' }, remoteAddress: '127.0.0.1' });
    expect(viaTunnel.statusCode).toBe(404);
    expect(viaTunnel.body).not.toContain(KEY);
    expect((await app.inject({ method: 'GET', url: '/docs/json' })).json().paths['/docs/prefill']).toBeUndefined();
  });

  it('rejects requests without a valid API key; health stays public', async () => {
    expect((await call('GET', '/v1/leads', undefined, null)).statusCode).toBe(401);
    expect((await call('GET', '/v1/leads', undefined, 'wrong')).json()).toMatchObject({ error: 'unauthorized' });
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
  });

  it('validates input with a uniform error shape', async () => {
    const bad = await call('POST', '/v1/leads', { firstName: 'A', phoneE164: '0791234567' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'validation_error', details: [expect.objectContaining({ message: expect.stringMatching(/E\.164/) })] });
    const rule = await call('POST', '/v1/routing-rules', { name: 'r', priority: 1, action: 'transfer' });
    expect(rule.statusCode).toBe(400);
    expect((await call('GET', '/v1/calls/00000000-0000-4000-8000-000000000000')).json()).toMatchObject({ error: 'not_found' });
  });

  it('full flow: profile -> campaign -> buyer -> rule -> knowledge -> lead -> call now -> inspect -> hang up', async () => {
    const profile = (await call('POST', '/v1/agent-profiles', { name: 'Adam', gender: 'male', systemPrompt: 'Calm, professional and brief. You speak for the lending team.' })).json();
    expect(profile).toMatchObject({ version: 1, latest: true, name: 'Adam', gender: 'male', voiceId: 'matthew' });
    const v2 = (await call('POST', `/v1/agent-profiles/${profile.profileId}/versions`, { systemPrompt: 'Calm, professional and brief (v2). You speak for the lending team.' })).json();
    expect(v2).toMatchObject({ version: 2, latest: true, profileId: profile.profileId, name: 'Adam', voiceId: 'matthew' });
    expect((await call('GET', `/v1/agent-profiles/${profile.id}`)).json().latest).toBe(false);

    const campaignRes = await call('POST', '/v1/campaigns', { name: 'it-campaign', agentProfileVersionId: v2.id, policy: { callingWindow: { startHour: 0, endHour: 24 } } });
    expect(campaignRes.statusCode).toBe(201);
    const campaign = campaignRes.json();
    expect(campaign.policy).toMatchObject({ maxAttempts: 3, callingWindow: { startHour: 0, endHour: 24 } });

    const buyer = (await call('POST', '/v1/buyers', { name: 'appeals-desk', displayName: 'our appeals specialist', phoneE164: '+15005550009', hoursStart: 0, hoursEnd: 24 })).json();
    expect(buyer).toMatchObject({ availableNow: true, unavailableReasons: [], activeTransfers: 0 });
    expect((await call('POST', '/v1/buyers', { name: 'appeals-desk', displayName: 'dup' })).statusCode).toBe(409);

    const rule = await call('POST', '/v1/routing-rules', { name: 'appeal', priority: 10, conditions: { intents: ['appeal_decision'] }, buyerId: buyer.id });
    expect(rule.statusCode).toBe(201);
    expect(rule.json()).toMatchObject({ action: 'transfer', buyerName: 'appeals-desk', conditionsValid: true });

    const explain = (await call('POST', '/v1/routing/explain', { intent: 'appeal_decision' })).json();
    expect(explain).toMatchObject({ action: 'transfer', rule: 'appeal', buyer: { name: 'appeals-desk' } });
    expect((await call('POST', '/v1/routing/explain', { intent: 'pricing_question' })).json().action).toBe('callback');

    await call('POST', '/v1/knowledge-articles', { topic: 'income_requirement', title: 'Min income', answer: 'The minimum is {{required_monthly_income}} per month.' });
    const lead = (await call('POST', '/v1/leads', { firstName: 'Sam', phoneE164: '+15005550006', rejectionCriteria: { required_monthly_income: 1500 } })).json();
    const answer = (await call('POST', '/v1/knowledge/answer', { question: 'what is the minimum income?', topic: 'income_requirement', leadId: lead.id })).json();
    expect(answer).toMatchObject({ found: true, spokenAnswer: 'The minimum is 1500 per month.' });
    expect((await call('POST', '/v1/knowledge/answer', { question: 'can I get a car?' })).json().found).toBe(false);

    const placed = await call('POST', '/v1/calls', { leadId: lead.id, campaignId: campaign.id });
    expect(placed.statusCode).toBe(202);
    const p = placed.json();
    expect(p).toMatchObject({ status: 'placed', next: `GET /v1/calls/${p.callSessionId}` });
    expect(tel.placed.at(-1)).toEqual({ to: '+15005550006', from: '+15005550006', voiceUrl: `https://example.test/twilio/voice?callSessionId=${p.callSessionId}` });

    expect((await call('POST', '/v1/calls', { leadId: lead.id, campaignId: campaign.id })).statusCode).toBe(409); // already being dialled

    const detail = (await call('GET', `/v1/calls/${p.callSessionId}`)).json();
    expect(detail).toMatchObject({ id: p.callSessionId, status: 'initiated', twilioCallSid: p.twilioCallSid, leadName: 'Sam', transcript: [], routingDecisions: [] });
    expect((await call('GET', `/v1/calls/${p.callSessionId}/events`)).json().map((e: { type: string }) => e.type)).toContain('call.dispatching');
    expect((await call('GET', `/v1/queue-items?campaignId=${campaign.id}`)).json()[0]).toMatchObject({ status: 'calling', attempts: 1 });

    expect((await call('POST', `/v1/calls/${p.callSessionId}/hangup`)).statusCode).toBe(202);
    expect(tel.hungUp).toEqual([p.twilioCallSid]);

    const camp = (await call('GET', `/v1/campaigns/${campaign.id}`)).json();
    expect(camp.queue).toEqual({ calling: 1 });
  });

  it('campaign create: agent + own instructions + selected knowledge + local presence caller ID + leads, in one request', async () => {
    const agent = (await call('POST', '/v1/agent-profiles', { name: 'Lina', gender: 'female', voiceId: 'amy', systemPrompt: 'Warm, patient and brief. You speak for the lending team.' })).json();
    expect((await call('POST', '/v1/agent-profiles', { name: 'X', gender: 'male', voiceId: 'amy', systemPrompt: 'Warm, patient and brief. You speak for the lending team.' })).json())
      .toMatchObject({ error: 'voice_gender_mismatch' });
    const lib = (await call('POST', '/v1/knowledge-articles', { topic: 'processing_time', title: 'Review time', answer: 'A review takes three to five business days.' })).json();
    const tx = (await call('POST', '/v1/phone-numbers', { e164: '+12145550100', label: 'Dallas', country: 'US', region: 'TX' }));
    expect(tx.statusCode).toBe(201);
    const ca = (await call('POST', '/v1/phone-numbers', { e164: '+13105550100', label: 'LA', country: 'US', region: 'CA' })).json();
    expect((await call('POST', '/v1/phone-numbers', { e164: '+13105550100', label: 'dup' })).statusCode).toBe(409);

    const mk = async (b: Record<string, unknown>) => (await call('POST', '/v1/leads', { firstName: 'Lp', ...b })).json();
    const texas = await mk({ phoneE164: '+12145551234', region: 'tx' });          // region match (case-insensitive)
    const la = await mk({ phoneE164: '+13105559999' });                            // no region: closest area code
    const uk = await mk({ phoneE164: '+442071234567', country: 'GB' });            // nothing local: platform default
    const dnc = await mk({ phoneE164: '+12145550000' });
    await call('PATCH', `/v1/leads/${dnc.id}`, { doNotCall: true });

    const res = await call('POST', '/v1/campaigns', {
      name: 'lp-campaign',
      agentProfileVersionId: agent.id,
      instructions: 'Ask {{first_name}} whether their income changed since the decision ({{rejection_reason}}).',
      policy: { callingWindow: { startHour: 0, endHour: 24 }, maxConcurrentCalls: 5 },
      knowledge: { articleIds: [lib.id], newArticles: [{ topic: 'appeal_process', title: 'Appeals (campaign)', answer: 'For this campaign, appeals are reviewed within two days.' }] },
      callerId: { mode: 'local_presence' },
      leadIds: [texas.id, la.id, uk.id, dnc.id],
    });
    expect(res.statusCode).toBe(201);
    const c = res.json();
    expect(c).toMatchObject({
      agentProfile: { id: agent.id, name: 'Lina', gender: 'female', voiceId: 'amy', version: 1, latestVersion: 1 },
      instructions: 'Ask {{first_name}} whether their income changed since the decision ({{rejection_reason}}).',
      knowledge: { scope: 'selected' },
      callerId: { mode: 'local_presence', phoneNumber: null },
      leads: { enqueued: 3, skippedDoNotCall: [dnc.id] },
    });
    expect(c.knowledge.articles.map((a: { topic: string }) => a.topic).sort()).toEqual(['appeal_process', 'processing_time']);

    // Caller ID per lead
    const preview = (await call('POST', `/v1/campaigns/${c.id}/caller-id/preview`, { leadIds: [texas.id, la.id, uk.id] })).json();
    expect(preview).toEqual([
      { leadId: texas.id, from: '+12145550100', phoneNumberId: tx.json().id, source: 'region' },
      { leadId: la.id, from: '+13105550100', phoneNumberId: ca.id, source: 'area_code' },
      { leadId: uk.id, from: '+15005550006', phoneNumberId: null, source: 'platform_default' },
    ]);

    // Knowledge is scoped: the campaign answers only from its selection; its private article never leaks to the library.
    const ask = async (topic: string, campaignId?: string) => (await call('POST', '/v1/knowledge/answer', { question: 'q?', topic, campaignId })).json();
    expect((await ask('processing_time', c.id)).spokenAnswer).toBe('A review takes three to five business days.');
    expect((await ask('appeal_process', c.id)).spokenAnswer).toBe('For this campaign, appeals are reviewed within two days.');
    expect((await ask('income_requirement', c.id)).found).toBe(false);   // in the library, not selected
    expect((await ask('income_requirement')).found).toBe(true);
    expect((await ask('appeal_process')).found).toBe(false);             // private to the campaign
    const library = (await call('GET', '/v1/knowledge-articles')).json();
    expect(library.some((a: { campaignId: string | null }) => a.campaignId !== null)).toBe(false);
    expect((await call('GET', `/v1/knowledge-articles?campaignId=${c.id}`)).json()).toHaveLength(1);

    // The real dial uses the chosen caller ID.
    const placed = await call('POST', '/v1/calls', { leadId: texas.id, campaignId: c.id });
    expect(placed.statusCode).toBe(202);
    expect(tel.placed.at(-1)).toMatchObject({ to: '+12145551234', from: '+12145550100' });
    await call('POST', `/v1/calls/${placed.json().callSessionId}/hangup`);

    // Its own private article can be kept when the selection is edited; another campaign's cannot be taken.
    const own = (await call('GET', `/v1/knowledge-articles?campaignId=${c.id}`)).json()[0];
    const kept = (await call('PATCH', `/v1/campaigns/${c.id}`, { knowledge: { articleIds: [own.id] } })).json();
    expect(kept.knowledge).toMatchObject({ scope: 'selected', articles: [{ id: own.id }] });
    const other = (await call('POST', '/v1/campaigns', { name: 'other', agentProfileVersionId: agent.id })).json();
    expect(other.instructions).toBeNull();
    expect((await call('PATCH', `/v1/campaigns/${other.id}`, { knowledge: { articleIds: [own.id] } })).json()).toMatchObject({ error: 'article_not_shared' });

    // A new agent version does not change the campaign until it switches; switching gender picks a matching voice.
    const agentV2 = (await call('POST', `/v1/agent-profiles/${agent.profileId}/versions`, { name: 'Omar', gender: 'male' })).json();
    expect(agentV2).toMatchObject({ version: 2, name: 'Omar', gender: 'male', voiceId: 'matthew', systemPrompt: agent.systemPrompt });
    expect((await call('GET', `/v1/campaigns/${c.id}`)).json().agentProfile).toMatchObject({ version: 1, latestVersion: 2, name: 'Lina' });

    // Reconfigure: newer agent version, cleared instructions, back to the whole library, fixed number.
    const patched = (await call('PATCH', `/v1/campaigns/${c.id}`, {
      agentProfileVersionId: agentV2.id, instructions: null, knowledge: { scope: 'all' }, callerId: { mode: 'fixed', phoneNumberId: ca.id },
    })).json();
    expect(patched).toMatchObject({
      agentProfile: { name: 'Omar', version: 2, latestVersion: 2 }, instructions: null,
      knowledge: { scope: 'all', articles: [] }, callerId: { mode: 'fixed', phoneNumber: { e164: '+13105550100' } },
    });
    expect((await call('POST', `/v1/campaigns/${c.id}/caller-id/preview`, { leadIds: [texas.id] })).json()[0]).toMatchObject({ from: '+13105550100', source: 'campaign_number' });
  });

  it('buyer names: a campaign renames what the AI calls a buyer, without touching routing or other campaigns', async () => {
    const agent = (await call('POST', '/v1/agent-profiles', { name: 'Adam', gender: 'male', systemPrompt: 'Calm, professional and brief. You speak for the lending team.' })).json();
    const buyer = (await call('POST', '/v1/buyers', { name: 'bn-appeals', displayName: 'our appeals specialist', phoneE164: '+15005550010', hoursStart: 0, hoursEnd: 24 })).json();
    await call('POST', '/v1/routing-rules', { name: 'bn', priority: 5, conditions: { intents: ['appeal_decision'] }, buyerId: buyer.id });

    const c = (await call('POST', '/v1/campaigns', {
      name: 'bn-campaign', agentProfileVersionId: agent.id,
      buyerNames: [{ buyerId: buyer.id, displayName: '  our senior appeals officer ' }],
    })).json();
    expect(c.buyers.find((b: { id: string }) => b.id === buyer.id)).toEqual({
      id: buyer.id, name: 'bn-appeals', defaultDisplayName: 'our appeals specialist', displayName: 'our senior appeals officer', custom: true, active: true,
    });
    const plain = (await call('POST', '/v1/campaigns', { name: 'bn-plain', agentProfileVersionId: agent.id })).json();
    expect(plain.buyers.find((b: { id: string }) => b.id === buyer.id)).toMatchObject({ displayName: 'our appeals specialist', custom: false });

    // The routing decision (what the AI says on transfer) uses the campaign's name; the buyer itself is unchanged.
    const explain = async (campaignId?: string) => (await call('POST', '/v1/routing/explain', { intent: 'appeal_decision', campaignId })).json();
    expect((await explain(c.id)).buyer).toMatchObject({ id: buyer.id, displayName: 'our senior appeals officer' });
    expect((await explain(plain.id)).buyer.displayName).toBe('our appeals specialist');
    expect((await explain()).buyer.displayName).toBe('our appeals specialist');
    expect((await call('GET', '/v1/buyers')).json().find((b: { id: string }) => b.id === buyer.id).displayName).toBe('our appeals specialist');

    // Setting the default name again (or []) resets it.
    const reset = (await call('PATCH', `/v1/campaigns/${c.id}`, { buyerNames: [{ buyerId: buyer.id, displayName: 'our appeals specialist' }] })).json();
    expect(reset.buyers.find((b: { id: string }) => b.id === buyer.id)).toMatchObject({ displayName: 'our appeals specialist', custom: false });

    const ghost = await call('POST', '/v1/campaigns', { name: 'bn-bad', agentProfileVersionId: agent.id, buyerNames: [{ buyerId: '00000000-0000-4000-8000-000000000009', displayName: 'x' }] });
    expect(ghost.json()).toMatchObject({ error: 'buyer_not_found' });
  });

  it('campaign create rejects bad configuration with precise errors', async () => {
    const agent = (await call('POST', '/v1/agent-profiles', { name: 'Adam', gender: 'male', systemPrompt: 'Calm, professional and brief. You speak for the lending team.' })).json();
    const base = { name: 'bad', agentProfileVersionId: agent.id };
    expect((await call('POST', '/v1/campaigns', { name: 'none' })).statusCode).toBe(400); // no agent
    expect((await call('POST', '/v1/campaigns', { ...base, agentProfileVersionId: '00000000-0000-4000-8000-000000000000' })).json()).toMatchObject({ error: 'agent_profile_not_found' });
    const typo = await call('POST', '/v1/campaigns', { ...base, instructions: 'Ask {{firstname}} about income.' });
    expect(typo.statusCode).toBe(400);
    expect(JSON.stringify(typo.json())).toContain('{{firstname}}');
    expect((await call('POST', '/v1/campaigns', { ...base, knowledge: { scope: 'selected' } })).statusCode).toBe(400);
    const ghostLead = await call('POST', '/v1/campaigns', { ...base, leadIds: ['00000000-0000-4000-8000-000000000001'] });
    expect(ghostLead.statusCode).toBe(422);
    expect(ghostLead.json()).toMatchObject({ error: 'lead_not_found', details: { leadIds: ['00000000-0000-4000-8000-000000000001'] } });
    const off = (await call('POST', '/v1/phone-numbers', { e164: '+12125550100', label: 'NY', active: false })).json();
    expect((await call('POST', '/v1/campaigns', { ...base, callerId: { phoneNumberId: off.id } })).json()).toMatchObject({ error: 'phone_number_inactive' });
    expect((await call('POST', '/v1/campaigns', { ...base, knowledge: { articleIds: ['00000000-0000-4000-8000-000000000002'] } })).json()).toMatchObject({ error: 'article_not_found' });
    // Nothing half-created.
    expect((await call('GET', '/v1/campaigns')).json().some((c: { name: string }) => c.name === 'bad')).toBe(false);
  });

  it('never surprise-dials later: outside the calling window -> 422 and the item is cancelled', async () => {
    const profile = (await call('POST', '/v1/agent-profiles', { name: 'Adam', gender: 'male', systemPrompt: 'You are calm and brief with {{first_name}}.' })).json();
    const hour = new Date().getUTCHours();
    const closed = { startHour: (hour + 2) % 24, endHour: ((hour + 3) % 24) || 24 };
    if (closed.endHour <= closed.startHour) closed.endHour = closed.startHour + 1;
    const campaign = (await call('POST', '/v1/campaigns', { name: 'closed', agentProfileVersionId: profile.id, policy: { callingWindow: closed } })).json();
    const lead = (await call('POST', '/v1/leads', { firstName: 'Ola', phoneE164: '+15005550007', timezone: 'UTC' })).json();
    const before = tel.placed.length;

    const res = await call('POST', '/v1/calls', { leadId: lead.id, campaignId: campaign.id });
    expect(res.statusCode).toBe(422);
    expect(res.json()).toMatchObject({ error: 'call_not_placed', details: { reason: 'outside_calling_window' } });
    expect(tel.placed.length).toBe(before);
    expect((await call('GET', `/v1/queue-items?leadId=${lead.id}`)).json()[0]).toMatchObject({ status: 'cancelled', lastOutcome: 'manual_dial_outside_calling_window' });
  });

  it('honours do-not-call and paused campaigns', async () => {
    const profile = (await call('POST', '/v1/agent-profiles', { name: 'Adam', gender: 'male', systemPrompt: 'You are calm and brief with {{first_name}}.' })).json();
    const campaign = (await call('POST', '/v1/campaigns', { name: 'dnc', agentProfileVersionId: profile.id, policy: { callingWindow: { startHour: 0, endHour: 24 } } })).json();
    const lead = (await call('POST', '/v1/leads', { firstName: 'Noa', phoneE164: '+15005550008' })).json();
    await call('PATCH', `/v1/leads/${lead.id}`, { doNotCall: true });
    expect((await call('POST', '/v1/calls', { leadId: lead.id, campaignId: campaign.id })).json()).toMatchObject({ error: 'do_not_call' });

    await call('PATCH', `/v1/leads/${lead.id}`, { doNotCall: false });
    await call('PATCH', `/v1/campaigns/${campaign.id}`, { status: 'paused' });
    expect((await call('POST', '/v1/calls', { leadId: lead.id, campaignId: campaign.id })).json()).toMatchObject({ error: 'campaign_not_active' });
    expect((await call('POST', `/v1/campaigns/${campaign.id}/queue`, { leadIds: [lead.id] })).statusCode).toBe(422);

    await call('PATCH', `/v1/campaigns/${campaign.id}`, { status: 'active' });
    const q = (await call('POST', `/v1/campaigns/${campaign.id}/queue`, { leadIds: [lead.id, lead.id] })).json();
    expect(q).toMatchObject({ enqueued: 1, skippedBusy: 0, items: [expect.objectContaining({ status: 'pending' })] });
  });
});

d('docs API-key prefill', () => {
  it('only hands the key to direct local requests, never through a tunnel/proxy', async () => {
    const { isDirectLocalRequest } = await import('../../src/http/openapi.js');
    const req = (remoteAddress: string, headers: Record<string, string>) => ({ socket: { remoteAddress }, headers }) as never;
    expect(isDirectLocalRequest(req('127.0.0.1', { host: 'localhost:3000' }))).toBe(true);
    expect(isDirectLocalRequest(req('::1', { host: '127.0.0.1:3000' }))).toBe(true);
    // cloudflared also connects from 127.0.0.1, but adds forwarding headers and keeps the public Host
    expect(isDirectLocalRequest(req('127.0.0.1', { host: 'x.trycloudflare.com', 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '1.2.3.4' }))).toBe(false);
    expect(isDirectLocalRequest(req('127.0.0.1', { host: 'localhost:3000', 'x-forwarded-for': '1.2.3.4' }))).toBe(false);
    expect(isDirectLocalRequest(req('192.168.1.20', { host: 'localhost:3000' }))).toBe(false);
  });
});
