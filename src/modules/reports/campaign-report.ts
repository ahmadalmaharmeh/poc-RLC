/**
 * Campaign report (pure): turns raw call/lead facts into the numbers the dashboard shows.
 * Kept free of I/O so every figure is unit-testable and defined in exactly one place.
 */

export interface RoutingFact { intent: string; action: string; status: string; buyer: string | null }
export interface CallFact {
  id: string;
  leadId: string;
  status: string;
  createdAt: Date;
  startedAt: Date | null;
  durationSeconds: number | null;
  callerNumber: string | null;
  collected: Record<string, unknown>;
  routing: RoutingFact[];
  customerTurns: number;
}
export interface LeadFact {
  leadId: string;
  name: string;
  phone: string;
  queueStatus: string;
  attempts: number;
  queueOutcome: string | null;
  requiredIncome: number | null;
  reportedIncome: number | null;
}

export const CALL_OUTCOMES = [
  'transferred', 'transfer_failed', 'callback_requested', 'information_collected', 'not_interested', 'wrong_person',
  'no_resolution', 'no_answer', 'busy', 'failed', 'cancelled', 'in_progress',
] as const;
export type CallOutcome = (typeof CALL_OUTCOMES)[number];

const LIVE = new Set(['initiated', 'ringing', 'in_progress']);
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)) ? Number(v) : null);

export const isAnswered = (c: CallFact) => c.startedAt !== null || c.status === 'completed';

/** One business outcome per call; the first matching rule wins (most valuable outcome first). */
export function classifyCall(c: CallFact): CallOutcome {
  if (LIVE.has(c.status)) return 'in_progress';
  if (!isAnswered(c)) return (['no_answer', 'busy', 'failed', 'cancelled'] as const).find((s) => s === c.status) ?? 'failed';
  if (c.routing.some((r) => r.status === 'connected')) return 'transferred';
  if (c.collected['identity_confirmed'] === false || c.collected['end_reason'] === 'wrong_person') return 'wrong_person';
  if (c.collected['end_reason'] === 'not_interested') return 'not_interested';
  if (c.routing.some((r) => r.action === 'transfer' && (r.status === 'buyer_no_answer' || r.status === 'failed'))) return 'transfer_failed';
  if (c.collected['callback_requested'] === true || c.routing.some((r) => r.status === 'callback_requested')) return 'callback_requested';
  if (num(c.collected['monthly_income']) !== null) return 'information_collected';
  return 'no_resolution';
}

/** The customer confirmed they are the lead (explicitly, or implicitly by giving information / being transferred). */
const rightParty = (c: CallFact) =>
  isAnswered(c) && c.collected['identity_confirmed'] !== false &&
  (c.collected['identity_confirmed'] === true || num(c.collected['monthly_income']) !== null || c.routing.length > 0);

const rate = (n: number, d: number) => (d > 0 ? Math.round((n / d) * 1000) / 10 : null); // percent, 1 decimal
const median = (xs: number[]) => {
  if (!xs.length) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : Math.round((s[m - 1]! + s[m]!) / 2);
};
const avg = (xs: number[]) => (xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null);
const countBy = <T>(xs: T[], key: (x: T) => string) => {
  const m = new Map<string, number>();
  for (const x of xs) m.set(key(x), (m.get(key(x)) ?? 0) + 1);
  return [...m].map(([k, count]) => ({ key: k, count })).sort((a, b) => b.count - a.count);
};

function zoned(d: Date, timeZone: string): { date: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(d);
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? '00';
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

function daysBetween(from: Date, to: Date, timeZone: string): string[] {
  const out: string[] = [];
  const last = zoned(new Date(to.getTime() - 1), timeZone).date;
  for (let t = from.getTime(); out.length < 400; t += 86_400_000) {
    const d = zoned(new Date(t), timeZone).date;
    if (out.at(-1) !== d) out.push(d);
    if (d >= last) break;
  }
  return out;
}

const DURATION_BUCKETS: [string, number][] = [['< 30s', 30], ['30–60s', 60], ['1–2 min', 120], ['2–3 min', 180], ['3–5 min', 300], ['5 min +', Infinity]];

export function buildCampaignReport(p: { calls: CallFact[]; leads: LeadFact[]; from: Date; to: Date; timeZone: string }) {
  const { calls, leads, timeZone } = p;
  const answered = calls.filter(isAnswered);
  const outcomeOf = new Map(calls.map((c) => [c.id, classifyCall(c)]));
  const rpc = answered.filter(rightParty);
  const talk = answered.map((c) => c.durationSeconds).filter((x): x is number => x !== null);
  const transferAttempts = calls.flatMap((c) => c.routing.filter((r) => r.action === 'transfer' && r.status !== 'skipped' && r.status !== 'decided' && r.status !== 'superseded'));

  // Lead-level funnel: a lead counts once at every stage it reached in any of its calls.
  const byLead = new Map<string, CallFact[]>();
  for (const c of calls) byLead.set(c.leadId, [...(byLead.get(c.leadId) ?? []), c]);
  const leadsWhere = (pred: (c: CallFact) => boolean) => [...byLead.values()].filter((cs) => cs.some(pred)).length;
  const income = (c: CallFact) => num(c.collected['monthly_income']);

  const requirementOf = new Map(leads.map((l) => [l.leadId, l]));
  const latestIncome = new Map<string, number>();
  for (const c of [...calls].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())) {
    const v = income(c);
    if (v !== null && c.collected['income_confirmed'] !== false) latestIncome.set(c.leadId, v);
  }
  const meets = [...latestIncome].filter(([leadId, v]) => {
    const req = requirementOf.get(leadId)?.requiredIncome;
    return req != null && v >= req;
  }).length;

  const stated = [...latestIncome.values()];
  const kpis = {
    leadsTotal: leads.length,
    leadsDialled: byLead.size,
    leadsReached: leadsWhere(isAnswered),
    callsTotal: calls.length,
    callsAnswered: answered.length,
    answerRate: rate(answered.length, calls.filter((c) => !LIVE.has(c.status)).length),
    rightPartyContacts: rpc.length,
    rightPartyRate: rate(rpc.length, answered.length),
    avgTalkSeconds: avg(talk),
    medianTalkSeconds: median(talk),
    totalTalkSeconds: talk.reduce((a, b) => a + b, 0),
    avgCustomerTurns: avg(answered.map((c) => c.customerTurns)),
    transfersAttempted: transferAttempts.length,
    transfersConnected: transferAttempts.filter((r) => r.status === 'connected').length,
    transferConnectRate: rate(transferAttempts.filter((r) => r.status === 'connected').length, transferAttempts.length),
    callbacks: calls.filter((c) => outcomeOf.get(c.id) === 'callback_requested').length,
    incomeCollected: leadsWhere((c) => income(c) !== null),
    incomeConfirmed: leadsWhere((c) => c.collected['income_confirmed'] === true),
    proofAvailable: leadsWhere((c) => c.collected['proof_available'] === true),
    meetsRequirement: meets,
    avgStatedIncome: avg(stated),
    callsInProgress: calls.filter((c) => LIVE.has(c.status)).length,
  };

  const funnel = [
    { stage: 'Leads in campaign', count: leads.length },
    { stage: 'Dialled', count: kpis.leadsDialled },
    { stage: 'Answered', count: kpis.leadsReached },
    { stage: 'Right person', count: leadsWhere(rightParty) },
    { stage: 'Income provided', count: kpis.incomeCollected },
    { stage: 'Income confirmed', count: kpis.incomeConfirmed },
    { stage: 'Proof available', count: kpis.proofAvailable },
  ];

  const days = daysBetween(p.from, p.to, timeZone);
  const daily = new Map(days.map((d) => [d, { date: d, calls: 0, answered: 0, transferred: 0 }]));
  const hourly = Array.from({ length: 24 }, (_, hour) => ({ hour, calls: 0, answered: 0 }));
  for (const c of calls) {
    const z = zoned(c.createdAt, timeZone);
    const day = daily.get(z.date);
    if (day) {
      day.calls++;
      if (isAnswered(c)) day.answered++;
      if (outcomeOf.get(c.id) === 'transferred') day.transferred++;
    }
    hourly[z.hour]!.calls++;
    if (isAnswered(c)) hourly[z.hour]!.answered++;
  }

  const callerIds = countBy(calls, (c) => c.callerNumber ?? 'platform default').map(({ key, count }) => {
    const ans = calls.filter((c) => (c.callerNumber ?? 'platform default') === key && isAnswered(c)).length;
    return { number: key, calls: count, answered: ans, answerRate: rate(ans, count) };
  });

  const buyers = new Map<string, { buyer: string; attempted: number; connected: number }>();
  for (const r of transferAttempts) {
    const b = buyers.get(r.buyer ?? 'unknown') ?? { buyer: r.buyer ?? 'unknown', attempted: 0, connected: 0 };
    b.attempted++;
    if (r.status === 'connected') b.connected++;
    buyers.set(b.buyer, b);
  }
  const allRouting = calls.flatMap((c) => c.routing);

  const lastCall = new Map<string, CallFact>();
  for (const c of calls) {
    const prev = lastCall.get(c.leadId);
    if (!prev || c.createdAt > prev.createdAt) lastCall.set(c.leadId, c);
  }

  return {
    range: { from: p.from.toISOString(), to: p.to.toISOString(), timeZone },
    kpis,
    funnel,
    outcomes: CALL_OUTCOMES.map((o) => ({ outcome: o, count: calls.filter((c) => outcomeOf.get(c.id) === o).length })).filter((o) => o.count > 0),
    callStatus: countBy(calls, (c) => c.status).map(({ key, count }) => ({ status: key, count })),
    queue: countBy(leads, (l) => l.queueStatus).map(({ key, count }) => ({ status: key, count })),
    routing: {
      intents: countBy(allRouting, (r) => r.intent).map(({ key, count }) => ({ intent: key, count })),
      actions: countBy(allRouting, (r) => r.action).map(({ key, count }) => ({ action: key, count })),
      buyers: [...buyers.values()].sort((a, b) => b.attempted - a.attempted),
    },
    daily: [...daily.values()],
    hourly,
    durations: DURATION_BUCKETS.map(([bucket, max], i) => ({
      bucket,
      count: talk.filter((s) => s < max && s >= (i ? DURATION_BUCKETS[i - 1]![1] : 0)).length,
    })),
    callerIds,
    leads: leads.map((l) => {
      const last = lastCall.get(l.leadId);
      const statedIncome = latestIncome.get(l.leadId) ?? null;
      const leadCalls = byLead.get(l.leadId) ?? [];
      return {
        leadId: l.leadId, name: l.name, phone: l.phone, queueStatus: l.queueStatus, attempts: l.attempts,
        calls: leadCalls.length,
        lastOutcome: last ? classifyCall(last) : null,
        lastCallAt: last?.createdAt.toISOString() ?? null,
        lastCallId: last?.id ?? null,
        reportedIncome: l.reportedIncome, statedIncome, requiredIncome: l.requiredIncome,
        meetsRequirement: statedIncome !== null && l.requiredIncome !== null ? statedIncome >= l.requiredIncome : null,
        transferred: leadCalls.some((c) => outcomeOf.get(c.id) === 'transferred'),
      };
    }),
  };
}
export type CampaignReport = ReturnType<typeof buildCampaignReport>;
