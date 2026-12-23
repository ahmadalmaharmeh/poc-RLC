import { describe, expect, it } from 'vitest';
import { buyerUnavailability, evaluateRouting, type Buyer, type Rule, type RoutingContext } from '../../src/modules/routing/routing-engine.js';
import { rankArticles, type Article } from '../../src/modules/knowledge/knowledge.service.js';
import { ConversationContext } from '../../src/modules/nova/conversation-context.js';
import { ToolExecutor, type ToolDeps } from '../../src/modules/nova/tools.js';
import type { Lead } from '../../src/domain/types.js';

const buyer = (id: string, over: Partial<Buyer> = {}): Buyer => ({
  id, name: id, displayName: `specialist ${id}`, phoneE164: '+962790000001', timezone: 'UTC', hoursStart: 9, hoursEnd: 18,
  maxConcurrentTransfers: 1, active: true, activeTransfers: 0, ...over,
});
const rule = (name: string, priority: number, over: Partial<Rule> = {}): Rule => ({
  id: name, name, priority, conditions: {}, action: 'transfer', buyerId: 'b1', fallbackAction: 'callback', ...over,
});
const noon = new Date('2026-01-05T12:00:00Z');
const ctx = (over: Partial<RoutingContext> = {}): RoutingContext => ({ intent: 'speak_to_agent', rejectionCode: 'INCOME_BELOW_REQUIREMENT', locale: 'en-US', income: null, now: noon, ...over });
const buyers = (...bs: Buyer[]) => new Map(bs.map((b) => [b.id, b]));

describe('routing engine', () => {
  it('first matching rule by priority wins; lower priority number first regardless of input order', () => {
    const rules = [rule('late', 50, { buyerId: 'b2' }), rule('early', 10, { buyerId: 'b1' })];
    const d = evaluateRouting(rules, buyers(buyer('b1'), buyer('b2')), ctx());
    expect(d).toMatchObject({ action: 'transfer', ruleName: 'early' });
    expect(d.buyer?.id).toBe('b1');
  });

  it('evaluates income bounds and treats unknown income as "does not match" (never as zero)', () => {
    const rules = [rule('high', 10, { conditions: { min_income: 1500 }, buyerId: 'b1' }), rule('low', 20, { conditions: { max_income: 1499 }, buyerId: 'b2' }), rule('any', 99, { buyerId: 'b3' })];
    const bs = buyers(buyer('b1'), buyer('b2'), buyer('b3'));
    expect(evaluateRouting(rules, bs, ctx({ income: 1800 })).buyer?.id).toBe('b1');
    expect(evaluateRouting(rules, bs, ctx({ income: 900 })).buyer?.id).toBe('b2');
    const unknown = evaluateRouting(rules, bs, ctx({ income: null }));
    expect(unknown.buyer?.id).toBe('b3');
    expect(unknown.trace[0]!.detail).toMatch(/income unknown/);
  });

  it('matches intent, rejection code and locale prefix', () => {
    const r = rule('r', 1, { conditions: { intents: ['appeal_decision'], rejection_codes: ['INCOME_BELOW_REQUIREMENT'], locales: ['en'] } });
    const bs = buyers(buyer('b1'));
    expect(evaluateRouting([r], bs, ctx({ intent: 'appeal_decision' })).action).toBe('transfer');
    expect(evaluateRouting([r], bs, ctx({ intent: 'complaint' })).action).toBe('callback');
    expect(evaluateRouting([r], bs, ctx({ intent: 'appeal_decision', locale: 'ar-JO' })).action).toBe('callback');
    expect(evaluateRouting([r], bs, ctx({ intent: 'appeal_decision', rejectionCode: 'OTHER' })).action).toBe('callback');
  });

  it('skips an unavailable buyer and tries the next matching rule before falling back', () => {
    const rules = [rule('first', 10, { buyerId: 'b1' }), rule('second', 20, { buyerId: 'b2' })];
    const d = evaluateRouting(rules, buyers(buyer('b1', { active: false }), buyer('b2')), ctx());
    expect(d).toMatchObject({ action: 'transfer', ruleName: 'second' });
    expect(d.trace[0]!.detail).toMatch(/blocked: b1 is inactive/);
  });

  it('uses the first matched rule\'s fallback when every matching buyer is unavailable', () => {
    const rules = [rule('only', 10, { buyerId: 'b1', fallbackAction: 'handled_by_ai' })];
    const d = evaluateRouting(rules, buyers(buyer('b1', { phoneE164: null })), ctx());
    expect(d).toMatchObject({ action: 'handled_by_ai', buyer: null });
    expect(d.reasons.join(' ')).toMatch(/no phone configured/);
  });

  it('defaults to a callback when nothing matches (never a silent drop)', () => {
    const d = evaluateRouting([rule('x', 1, { conditions: { intents: ['complaint'] } })], buyers(buyer('b1')), ctx());
    expect(d).toMatchObject({ action: 'callback', ruleId: null });
  });

  it('a non-transfer rule decides immediately', () => {
    const d = evaluateRouting([rule('cb', 1, { action: 'callback', buyerId: null }), rule('t', 2)], buyers(buyer('b1')), ctx());
    expect(d).toMatchObject({ action: 'callback', ruleName: 'cb' });
  });
});

describe('buyer availability', () => {
  it('honours business hours in the buyer\'s own timezone (open 9-18)', () => {
    const b = buyer('b', { timezone: 'Asia/Amman' }); // UTC+2 in winter
    expect(buyerUnavailability(b, new Date('2026-01-05T08:00:00Z'))).toEqual([]); // 10:00 local
    expect(buyerUnavailability(b, new Date('2026-01-05T17:00:00Z'))[0]).toMatch(/outside business hours/); // 19:00 local
  });
  it('respects concurrent transfer capacity', () => {
    expect(buyerUnavailability(buyer('b', { activeTransfers: 1 }), noon)[0]).toMatch(/at capacity/);
    expect(buyerUnavailability(buyer('b', { activeTransfers: 1, maxConcurrentTransfers: 2 }), noon)).toEqual([]);
  });
});

describe('knowledge ranking', () => {
  const arts: Article[] = [
    { id: '1', topic: 'processing_time', title: 't', keywords: ['long', 'days', 'wait'], answer: 'a' },
    { id: '2', topic: 'accepted_documents', title: 'd', keywords: ['document', 'payslip', 'proof'], answer: 'b' },
  ];
  it('an exact topic wins over keyword guesses', () => {
    expect(rankArticles(arts, 'processing_time', 'what documents do you accept')?.id).toBe('1');
  });
  it('falls back to keyword overlap when the topic is unknown', () => {
    expect(rankArticles(arts, 'appeal_process', 'is a payslip enough as proof')?.id).toBe('2');
  });
  it('matches plural and singular forms ("documents" ~ "document", "payslips" ~ "payslip")', () => {
    expect(rankArticles(arts, undefined, 'What documents do I need?')?.id).toBe('2');
    expect(rankArticles(arts, undefined, 'are two payslips ok')?.id).toBe('2');
  });
  it('returns null instead of guessing when nothing matches', () => {
    expect(rankArticles(arts, undefined, 'what is the weather like')).toBeNull();
  });
});

describe('live tools: lookup_answer and route_to_buyer', () => {
  const lead = { id: 'l1', firstName: 'Sam', rejectionReason: 'income', rejectionCode: 'INCOME_BELOW_REQUIREMENT', locale: 'en-US', rejectionCriteria: {} } as unknown as Lead;
  const mk = (over: Partial<ToolDeps> = {}) => {
    const context = new ConversationContext(lead);
    context.record('monthly_income', '1800');
    const calls: unknown[] = [];
    const deps: ToolDeps = {
      callSessionId: 's1', lead,
      knowledge: { answer: async () => ({ article: { id: 'a', topic: 'processing_time', title: 't', keywords: [], answer: 'x' }, text: 'Three to five business days.' }) },
      routing: {
        decide: async (r) => {
          calls.push(r);
          return {
            decisionId: 'd1',
            decision: { action: 'transfer', ruleId: 'r', ruleName: 'rule', buyer: buyer('b1'), reasons: [], trace: [] },
          };
        },
      },
      ...over,
    };
    return { exec: new ToolExecutor(context, deps), calls };
  };

  it('lookup_answer returns the approved text and tells the model to use only that', async () => {
    const o = await mk().exec.execute('lookup_answer', { topic: 'processing_time', question: 'how long?' });
    expect(o.result).toMatchObject({ found: true, approved_answer: 'Three to five business days.' });
    expect(String(o.result.next_step)).toMatch(/ONLY the approved_answer/);
  });

  it('lookup_answer with no approved answer forbids guessing and points to route_to_buyer', async () => {
    const { exec } = mk({ knowledge: { answer: async () => null } });
    const o = await exec.execute('lookup_answer', { topic: 'data_privacy', question: 'x' });
    expect(o.result.found).toBe(false);
    expect(String(o.result.next_step)).toMatch(/Do NOT guess[\s\S]*route_to_buyer/);
  });

  it('route_to_buyer passes validated income and returns a transfer instruction', async () => {
    const { exec, calls } = mk();
    const o = await exec.execute('route_to_buyer', { intent: 'speak_to_agent', reason: 'wants a person' });
    expect(calls[0]).toMatchObject({ income: 1800, intent: 'speak_to_agent', callSessionId: 's1', campaignId: null });
    expect(o.transfer).toMatchObject({ decisionId: 'd1', phoneE164: '+962790000001' });
    expect(String(o.result.next_step)).toMatch(/connecting them[\s\S]*Do NOT call end_call/);
  });

  it("route_to_buyer decides within the call's campaign, so the campaign's buyer names are spoken", async () => {
    const { exec, calls } = mk({ campaignId: 'c1' });
    await exec.execute('route_to_buyer', { intent: 'speak_to_agent', reason: 'wants a person' });
    expect(calls[0]).toMatchObject({ campaignId: 'c1' });
  });

  it('route_to_buyer falls back to a callback instruction when the engine says so', async () => {
    const { exec } = mk({ routing: { decide: async () => ({ decisionId: 'd2', decision: { action: 'callback', ruleId: null, ruleName: null, buyer: null, reasons: [], trace: [] } }) } });
    const o = await exec.execute('route_to_buyer', { intent: 'complaint', reason: 'unhappy' });
    expect(o.transfer).toBeUndefined();
    expect(o.collectedPatch).toEqual({ callback_requested: true });
    expect(String(o.result.next_step)).toMatch(/call them back[\s\S]*callback_requested/);
  });

  it('rejects intents outside the closed list and works safely without deps', async () => {
    expect((await mk().exec.execute('route_to_buyer', { intent: 'give_me_a_loan', reason: 'x' })).result.ok).toBe(false);
    const bare = new ToolExecutor(new ConversationContext(lead));
    expect((await bare.execute('route_to_buyer', { intent: 'other', reason: 'x' })).result.error).toBe('tool_unavailable');
  });
});
