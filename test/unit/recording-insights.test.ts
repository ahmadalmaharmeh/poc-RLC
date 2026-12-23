import { describe, expect, it } from 'vitest';
import { MemoryObjectStore, parseRange } from '../../src/infra/storage/object-store.js';
import { normalizeForMatch, overallScore, validateEvidence } from '../../src/modules/insights/evidence-validator.js';
import { callInsightsSchema, type CallInsights } from '../../src/modules/insights/insights.schema.js';
import { PlaybackLinkSigner } from '../../src/modules/recording/playback-link.js';

const TRANSCRIPT = [
  'Hi Sam, this is Adam calling about your application.',
  'Yeah, my monthly income is now 1,800 dollars.',
  "I'm not sure I want to apply again — it took forever last time.",
];

const base = (): CallInsights => ({
  headline: 'Sam reports higher income, open to re-application',
  summary: 'The agent called Sam about the declined application. Sam reported a higher income and agreed to a callback.',
  outcome: { result: 'callback_scheduled', detail: 'Callback agreed.' },
  customer: { sentiment: 'mixed', sentiment_trend: 'improving', interest_level: 'medium', sentiment_evidence: "I'm not sure I want to apply again" },
  key_points: ['Income increased to 1,800'],
  customer_needs: [{ need: 'Faster process', addressed: false }],
  objections: [{ objection: 'Slow process last time', handling: 'partially_resolved', quote: 'it took forever last time' }],
  facts: [
    { label: 'monthly_income', value: '1,800 dollars', quote: 'my monthly income is now 1,800 dollars' },
    { label: 'employer', value: 'Acme', quote: 'I work at Acme Corp' }, // invented: not in the transcript
  ],
  next_actions: [{ action: 'Call back with document list', owner: 'sales_team', priority: 'high', due: null }],
  agent_scorecard: [
    { criterion: 'opening_and_identity', score: 4, note: 'ok' },
    { criterion: 'objection_handling', score: 3, note: 'ok' },
    { criterion: 'opening_and_identity', score: 1, note: 'duplicate' },
  ],
  compliance_flags: [{ type: 'misleading_statement', severity: 'high', detail: 'Promised approval', quote: 'you are guaranteed approval' }],
  coaching_tips: [],
});

describe('insights evidence validation (hallucination guard)', () => {
  it('keeps verbatim quotes (tolerant of punctuation/case/dashes), removes invented ones and flags them', () => {
    const { insights, flags } = validateEvidence(base(), TRANSCRIPT);
    expect(insights.facts[0]!.quote).toBe('my monthly income is now 1,800 dollars');
    expect(insights.facts[1]!.quote).toBeNull();
    expect(insights.facts[1]!.value).toBe('Acme'); // value kept, but no longer presented as evidenced
    expect(insights.customer.sentiment_evidence).not.toBeNull();
    expect(insights.objections[0]!.quote).toBe('it took forever last time');
    expect(flags).toEqual(expect.arrayContaining(['unverified_quote:facts.1', 'unverified_quote:compliance_flags.0']));
    expect(insights.evidence).toEqual({ checked: 5, verified: 3 });
  });

  it('downgrades an unevidenced high-severity compliance flag and de-duplicates scorecard criteria', () => {
    const { insights, flags } = validateEvidence(base(), TRANSCRIPT);
    expect(insights.compliance_flags[0]!.severity).toBe('medium');
    expect(insights.agent_scorecard.map((s) => s.criterion)).toEqual(['opening_and_identity', 'objection_handling']);
    expect(flags).toContain('duplicate_criterion:opening_and_identity');
  });

  it('computes the overall score on the server, never from the model', () => {
    const { insights } = validateEvidence(base(), TRANSCRIPT);
    expect(overallScore(insights)).toBe(3.5);
    expect(overallScore({ agent_scorecard: [] })).toBeNull();
  });

  it('normalises typography without merging words', () => {
    expect(normalizeForMatch('  It’s — FINE!! ')).toBe("it's fine");
  });

  it('the schema rejects out-of-range scores and unknown outcomes (model output is untrusted)', () => {
    const bad = { ...base(), agent_scorecard: [{ criterion: 'purpose_clarity', score: 7, note: '' }] };
    expect(callInsightsSchema.safeParse(bad).success).toBe(false);
    expect(callInsightsSchema.safeParse({ ...base(), outcome: { result: 'sold', detail: '' } }).success).toBe(false);
    expect(callInsightsSchema.safeParse(base()).success).toBe(true);
  });
});

describe('recording playback links', () => {
  const signer = new PlaybackLinkSigner('0123456789abcdef-secret', 600);
  const id = '7d1c4a39-4b4b-4d39-9d41-3c7b9a0f2a11';
  const parse = (url: string) => {
    const u = new URL(url, 'http://x');
    return { exp: Number(u.searchParams.get('exp')), sig: u.searchParams.get('sig')!, dl: u.searchParams.get('dl') === '1' };
  };

  it('verifies its own link and rejects tampering, another recording, or a changed disposition', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const { url, expiresAt } = signer.sign(id, { now });
    expect(url.startsWith(`/media/recordings/${id}?`)).toBe(true);
    expect(expiresAt.toISOString()).toBe('2026-12-16T10:10:00.000Z');
    const p = parse(url);
    expect(signer.verify(id, p.exp, p.sig, false, now)).toBe('ok');
    expect(signer.verify(id, p.exp + 60, p.sig, false, now)).toBe('invalid');
    expect(signer.verify('11111111-1111-4111-8111-111111111111', p.exp, p.sig, false, now)).toBe('invalid');
    expect(signer.verify(id, p.exp, p.sig, true, now)).toBe('invalid');
    expect(signer.verify(id, p.exp, `${p.sig.slice(0, -1)}A`, false, now)).toBe('invalid');
  });

  it('expires', () => {
    const now = new Date('2026-12-16T10:00:00Z');
    const p = parse(signer.sign(id, { now }).url);
    expect(signer.verify(id, p.exp, p.sig, false, new Date('2026-12-16T10:10:01Z'))).toBe('expired');
  });

  it('a different secret cannot verify the link', () => {
    const p = parse(signer.sign(id).url);
    expect(new PlaybackLinkSigner('another-secret-value-123', 600).verify(id, p.exp, p.sig, false)).toBe('invalid');
  });
});

describe('HTTP range parsing + memory store', () => {
  it('parses single ranges and rejects unsatisfiable ones', () => {
    expect(parseRange('bytes=0-99', 1000)).toEqual({ start: 0, end: 99 });
    expect(parseRange('bytes=900-', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=-100', 1000)).toEqual({ start: 900, end: 999 });
    expect(parseRange('bytes=0-5000', 1000)).toEqual({ start: 0, end: 999 });
    expect(parseRange('bytes=1000-', 1000)).toBeNull();
    expect(parseRange('bytes=5-1', 1000)).toBeNull();
    expect(parseRange('bytes=0-1,5-9', 1000)).toBeNull();
    expect(parseRange('items=0-1', 1000)).toBeNull();
  });

  it('serves byte ranges with a Content-Range', async () => {
    const s = new MemoryObjectStore();
    await s.put('k', Buffer.from('0123456789'), 'audio/wav');
    const r = await s.get('k', 'bytes=2-5');
    const chunks: Buffer[] = [];
    for await (const c of r!.body) chunks.push(Buffer.from(c as Buffer));
    expect(Buffer.concat(chunks).toString()).toBe('2345');
    expect(r!.contentRange).toBe('bytes 2-5/10');
    expect(await s.get('missing')).toBeNull();
  });
});
