import { describe, expect, it } from 'vitest';
import { buildCampaignReport, classifyCall, type CallFact, type LeadFact } from '../../src/modules/reports/campaign-report.js';

let seq = 0;
const call = (p: Partial<CallFact> = {}): CallFact => ({
  id: `c${++seq}`,
  leadId: 'L1',
  status: 'completed',
  createdAt: new Date('2026-12-15T10:00:00Z'),
  startedAt: new Date('2026-12-15T10:00:05Z'),
  durationSeconds: 90,
  callerNumber: null,
  collected: {},
  routing: [],
  customerTurns: 4,
  ...p,
});
const lead = (p: Partial<LeadFact> = {}): LeadFact => ({
  leadId: 'L1', name: 'Sam', phone: '+15550000001', queueStatus: 'completed', attempts: 1,
  queueOutcome: null, requiredIncome: 1000, reportedIncome: 600, ...p,
});
const unanswered = { startedAt: null, durationSeconds: null };

describe('classifyCall', () => {
  it('maps unanswered statuses directly', () => {
    expect(classifyCall(call({ status: 'no_answer', ...unanswered }))).toBe('no_answer');
    expect(classifyCall(call({ status: 'busy', ...unanswered }))).toBe('busy');
    expect(classifyCall(call({ status: 'weird', ...unanswered }))).toBe('failed');
  });

  it('reports live calls as in progress', () => {
    expect(classifyCall(call({ status: 'in_progress' }))).toBe('in_progress');
    expect(classifyCall(call({ status: 'ringing', ...unanswered }))).toBe('in_progress');
  });

  it('applies the priority order: transferred beats everything else', () => {
    const routing = [{ intent: 'appeal', action: 'transfer', status: 'connected', buyer: 'Appeals' }];
    expect(classifyCall(call({ routing, collected: { monthly_income: 900, end_reason: 'not_interested' } }))).toBe('transferred');
  });

  it('detects wrong person, not interested, failed transfer, callback, information', () => {
    expect(classifyCall(call({ collected: { identity_confirmed: false } }))).toBe('wrong_person');
    expect(classifyCall(call({ collected: { end_reason: 'not_interested' } }))).toBe('not_interested');
    expect(classifyCall(call({ routing: [{ intent: 'x', action: 'transfer', status: 'buyer_no_answer', buyer: 'B' }] }))).toBe('transfer_failed');
    expect(classifyCall(call({ collected: { callback_requested: true } }))).toBe('callback_requested');
    expect(classifyCall(call({ collected: { monthly_income: '1200' } }))).toBe('information_collected');
    expect(classifyCall(call())).toBe('no_resolution');
  });
});

describe('buildCampaignReport', () => {
  const from = new Date('2026-12-14T00:00:00Z');
  const to = new Date('2026-12-16T00:00:00Z');

  it('computes KPIs, funnel and per-lead results consistently', () => {
    const calls = [
      call({ leadId: 'L1', status: 'no_answer', ...unanswered, createdAt: new Date('2026-12-14T09:00:00Z') }),
      call({ leadId: 'L1', collected: { identity_confirmed: true, monthly_income: 1200, income_confirmed: true }, durationSeconds: 100,
        routing: [{ intent: 'reapply', action: 'transfer', status: 'connected', buyer: 'Sales' }], callerNumber: '+15551112222' }),
      call({ leadId: 'L2', collected: { identity_confirmed: false }, durationSeconds: 20 }),
    ];
    const leads = [lead(), lead({ leadId: 'L2', name: 'Kim', requiredIncome: 2000 }), lead({ leadId: 'L3', queueStatus: 'pending', attempts: 0 })];
    const r = buildCampaignReport({ calls, leads, from, to, timeZone: 'UTC' });

    expect(r.kpis).toMatchObject({
      leadsTotal: 3, leadsDialled: 2, leadsReached: 2, callsTotal: 3, callsAnswered: 2,
      answerRate: 66.7, rightPartyContacts: 1, rightPartyRate: 50,
      transfersAttempted: 1, transfersConnected: 1, transferConnectRate: 100,
      incomeCollected: 1, incomeConfirmed: 1, meetsRequirement: 1, medianTalkSeconds: 60, totalTalkSeconds: 120,
    });
    expect(r.funnel.map((s) => s.count)).toEqual([3, 2, 2, 1, 1, 1, 0]);
    expect(r.outcomes).toEqual([
      { outcome: 'transferred', count: 1 }, { outcome: 'wrong_person', count: 1 }, { outcome: 'no_answer', count: 1 },
    ]);

    const l1 = r.leads.find((l) => l.leadId === 'L1')!;
    expect(l1).toMatchObject({ calls: 2, lastOutcome: 'transferred', statedIncome: 1200, meetsRequirement: true, transferred: true });
    expect(r.leads.find((l) => l.leadId === 'L3')).toMatchObject({ calls: 0, lastOutcome: null, meetsRequirement: null });

    expect(r.callerIds).toContainEqual({ number: '+15551112222', calls: 1, answered: 1, answerRate: 100 });
    expect(r.routing.buyers).toEqual([{ buyer: 'Sales', attempted: 1, connected: 1 }]);
    expect(r.durations.find((d) => d.bucket === '< 30s')!.count).toBe(1);
    expect(r.durations.find((d) => d.bucket === '1–2 min')!.count).toBe(1);
  });

  it('excludes live calls from the answer-rate denominator', () => {
    const r = buildCampaignReport({ calls: [call(), call({ status: 'ringing', ...unanswered })], leads: [lead()], from, to, timeZone: 'UTC' });
    expect(r.kpis.answerRate).toBe(100);
    expect(r.kpis.callsInProgress).toBe(1);
  });

  it('buckets days and hours in the requested time zone', () => {
    // 22:30 UTC on Dec 14 is 01:30 on Dec 15 in Amman (UTC+3).
    const calls = [call({ createdAt: new Date('2026-12-14T22:30:00Z') })];
    const amman = buildCampaignReport({ calls, leads: [lead()], from, to, timeZone: 'Asia/Amman' });
    expect(amman.daily.find((d) => d.calls === 1)?.date).toBe('2026-12-15');
    expect(amman.hourly[1]!.calls).toBe(1);

    const utc = buildCampaignReport({ calls, leads: [lead()], from, to, timeZone: 'UTC' });
    expect(utc.daily.map((d) => d.date)).toEqual(['2026-12-14', '2026-12-15']);
    expect(utc.daily[0]!.calls).toBe(1);
    expect(utc.hourly[22]!.calls).toBe(1);
  });

  it('ignores an income the customer later corrected as unconfirmed', () => {
    const calls = [call({ collected: { monthly_income: 1500, income_confirmed: false } })];
    const r = buildCampaignReport({ calls, leads: [lead()], from, to, timeZone: 'UTC' });
    expect(r.kpis.meetsRequirement).toBe(0);
    expect(r.leads[0]!.statedIncome).toBeNull();
  });
});
