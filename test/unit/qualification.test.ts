import { describe, expect, it } from 'vitest';
import type { Lead, TranscriptLine } from '../../src/domain/types.js';
import type { CallAnalysis } from '../../src/modules/analysis/schema.js';
import { validateSemantics } from '../../src/modules/analysis/semantic-validator.js';
import { QualificationEngine } from '../../src/modules/qualification/qualification-engine.js';

const lead: Lead = {
  id: 'l1', buyerId: null, firstName: 'Sam', fullName: 'Sam T', phoneE164: '+15005550006', locale: 'en-US', timezone: 'UTC',
  region: null,
  country: null,
  rejectionCode: 'INCOME_BELOW_REQUIREMENT', rejectionReason: 'Income below requirement',
  rejectionCriteria: { required_monthly_income: 1500 }, reportedData: { monthly_income: 1200 }, doNotCall: false,
};
const now = new Date('2026-01-01T00:00:00Z');
const analysis = (over: Partial<CallAnalysis> & { income?: number | null; verified?: boolean } = {}): CallAnalysis => ({
  call_outcome: 'potentially_qualified',
  customer_interested: true,
  extracted_information: { monthly_income: over.income === undefined ? 1800 : over.income, income_verified: over.verified ?? false, proof_available: true },
  rejection_reason_resolved: false,
  missing_information: [],
  follow_up_required: false,
  recommended_next_action: 'request_income_proof',
  evidence: [{ field: 'monthly_income', quote: 'my monthly income is now 1800' }],
  summary: 's',
  ...over,
});
const transcript: TranscriptLine[] = [
  { sequence: 1, speaker: 'ASSISTANT', text: 'Has your income changed?', occurredAt: now },
  { sequence: 2, speaker: 'USER', text: 'Yes, My monthly income is now 1,800!', occurredAt: now },
];
const engine = new QualificationEngine();
const run = (a: CallAnalysis, t = transcript) => engine.evaluate({ lead, analysis: a, flags: validateSemantics(a, t), now });

describe('semantic validation', () => {
  it('accepts a claim backed by a verbatim user quote (case/punctuation-insensitive)', () => {
    expect(validateSemantics(analysis(), transcript)).toEqual([]);
  });
  it('flags income that is only supported by an ASSISTANT line (prompt-injection / hallucination guard)', () => {
    const t: TranscriptLine[] = [{ sequence: 1, speaker: 'ASSISTANT', text: 'my monthly income is now 1800', occurredAt: now }];
    expect(validateSemantics(analysis(), t)).toContain('income_not_grounded_in_transcript');
  });
  it('accepts income recorded by the validated tool path when no quote exists', () => {
    const a = analysis({ evidence: [] });
    expect(validateSemantics(a, transcript, { monthly_income: 1800 })).toEqual([]);
  });
  it('flags verification claimed without evidence', () => {
    expect(validateSemantics(analysis({ verified: true }), transcript)).toContain('income_marked_verified_without_evidence');
  });
});

describe('income qualification rule', () => {
  it('unverified claim above threshold => requires_verification + income proof + follow-up (never resolved)', () => {
    const d = run(analysis());
    expect(d).toMatchObject({ status: 'requires_verification', nextAction: 'request_income_proof', verificationRequired: true, rejectionReasonResolved: false });
    expect(d.followUpAt).not.toBeNull();
  });
  it('verified claim above threshold => potentially_qualified (resubmit for review), not approved', () => {
    const a = analysis({ verified: true, evidence: [{ field: 'monthly_income', quote: 'income is now 1800' }, { field: 'income_verified', quote: 'Yes, My monthly income is now 1,800' }] });
    expect(run(a)).toMatchObject({ status: 'potentially_qualified', nextAction: 'resubmit_for_review', rejectionReasonResolved: true });
  });
  it('income below requirement => still_rejected', () => {
    const t: TranscriptLine[] = [{ sequence: 1, speaker: 'USER', text: 'I earn 1300 a month', occurredAt: now }];
    const a = analysis({ income: 1300, evidence: [{ field: 'monthly_income', quote: 'I earn 1300 a month' }] });
    expect(run(a, t).status).toBe('still_rejected');
  });
  it('ungrounded claim is ignored => insufficient_information (model cannot invent a qualification)', () => {
    const t: TranscriptLine[] = [{ sequence: 1, speaker: 'USER', text: 'hello', occurredAt: now }];
    expect(run(analysis(), t).status).toBe('insufficient_information');
  });
  it('ungrounded claim + callback wanted => follow_up_required', () => {
    const t: TranscriptLine[] = [{ sequence: 1, speaker: 'USER', text: 'call me later', occurredAt: now }];
    expect(run(analysis({ follow_up_required: true }), t)).toMatchObject({ status: 'follow_up_required', nextAction: 'schedule_follow_up' });
  });
  it('declined customer => not_interested, regardless of the model outcome', () => {
    expect(run(analysis({ customer_interested: false }))).toMatchObject({ status: 'not_interested', queueDisposition: 'closed' });
  });
  it('unknown rejection code => insufficient_information via no_rule', () => {
    const d = engine.evaluate({ lead: { ...lead, rejectionCode: 'SOMETHING_ELSE' }, analysis: analysis(), flags: [], now });
    expect(d.ruleId).toBe('no_rule');
  });
});
