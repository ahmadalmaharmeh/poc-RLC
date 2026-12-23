import { z } from 'zod';
import { localHour } from '../scheduler/campaign-policy.js';

export const INTENTS = ['appeal_decision', 'document_help', 'pricing_question', 'speak_to_agent', 'complaint', 'other'] as const;
export type Intent = (typeof INTENTS)[number];

/** Strict on purpose: a typo in a rule's conditions must fail loudly, not silently match everything. */
export const conditionsSchema = z
  .object({
    intents: z.array(z.enum(INTENTS)).min(1).optional(),
    rejection_codes: z.array(z.string()).min(1).optional(),
    locales: z.array(z.string()).min(1).optional(), // prefix match: "en" matches "en-US"
    min_income: z.number().nonnegative().optional(),
    max_income: z.number().nonnegative().optional(),
  })
  .strict();
export type Conditions = z.infer<typeof conditionsSchema>;

export type RouteAction = 'transfer' | 'callback' | 'handled_by_ai';

export interface Buyer {
  id: string;
  name: string;
  displayName: string;
  phoneE164: string | null;
  timezone: string;
  hoursStart: number;
  hoursEnd: number;
  maxConcurrentTransfers: number;
  active: boolean;
  /** Transfers currently in flight to this buyer (computed by the repository). */
  activeTransfers: number;
}

export interface Rule {
  id: string;
  name: string;
  priority: number;
  conditions: Conditions;
  action: RouteAction;
  buyerId: string | null;
  fallbackAction: 'callback' | 'handled_by_ai';
}

export interface RoutingContext {
  intent: Intent;
  rejectionCode: string;
  locale: string;
  /** Monthly income the customer stated during this call (validated), or null. */
  income: number | null;
  now: Date;
}

export interface TraceEntry {
  rule: string;
  priority: number;
  matched: boolean;
  detail: string;
}

export interface RoutingDecision {
  action: RouteAction;
  ruleId: string | null;
  ruleName: string | null;
  buyer: Buyer | null;
  reasons: string[];
  trace: TraceEntry[];
}

/** Why a buyer cannot take a transfer right now (empty = available). */
export function buyerUnavailability(b: Buyer | undefined, now: Date): string[] {
  if (!b) return ['buyer not found'];
  const why: string[] = [];
  if (!b.active) why.push(`${b.name} is inactive`);
  if (!b.phoneE164) why.push(`${b.name} has no phone configured`);
  const h = localHour(now, b.timezone);
  if (!(h >= b.hoursStart && h < b.hoursEnd)) why.push(`${b.name} is outside business hours (${h}:00 ${b.timezone}, open ${b.hoursStart}-${b.hoursEnd})`);
  if (b.activeTransfers >= b.maxConcurrentTransfers) why.push(`${b.name} is at capacity (${b.activeTransfers}/${b.maxConcurrentTransfers})`);
  return why;
}

function mismatches(c: Conditions, ctx: RoutingContext): string[] {
  const m: string[] = [];
  if (c.intents && !c.intents.includes(ctx.intent)) m.push(`intent ${ctx.intent} not in [${c.intents.join(', ')}]`);
  if (c.rejection_codes && !c.rejection_codes.includes(ctx.rejectionCode)) m.push(`rejection ${ctx.rejectionCode} not in [${c.rejection_codes.join(', ')}]`);
  if (c.locales && !c.locales.some((l) => ctx.locale.toLowerCase().startsWith(l.toLowerCase()))) m.push(`locale ${ctx.locale} not in [${c.locales.join(', ')}]`);
  if (c.min_income !== undefined) {
    if (ctx.income === null) m.push('income unknown (rule needs min_income)');
    else if (ctx.income < c.min_income) m.push(`income ${ctx.income} < min ${c.min_income}`);
  }
  if (c.max_income !== undefined) {
    if (ctx.income === null) m.push('income unknown (rule needs max_income)');
    else if (ctx.income > c.max_income) m.push(`income ${ctx.income} > max ${c.max_income}`);
  }
  return m;
}

/**
 * Deterministic, side-effect-free routing. Rules are tried in priority order (then name, for stable ties).
 *  - first matching non-transfer rule decides immediately;
 *  - a matching transfer rule decides only if its buyer is available; otherwise later matching rules are tried;
 *  - if every matching transfer rule was blocked, the first of them supplies the fallback action;
 *  - if nothing matched, the safe default is a callback.
 * The full trace is returned so every decision is explainable.
 */
export function evaluateRouting(rules: Rule[], buyers: Map<string, Buyer>, ctx: RoutingContext): RoutingDecision {
  const ordered = [...rules].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  const trace: TraceEntry[] = [];
  let blocked: { rule: Rule; why: string[] } | null = null;

  for (const rule of ordered) {
    const bad = mismatches(rule.conditions, ctx);
    if (bad.length) {
      trace.push({ rule: rule.name, priority: rule.priority, matched: false, detail: bad.join('; ') });
      continue;
    }
    if (rule.action !== 'transfer') {
      trace.push({ rule: rule.name, priority: rule.priority, matched: true, detail: `action ${rule.action}` });
      return { action: rule.action, ruleId: rule.id, ruleName: rule.name, buyer: null, reasons: [`matched rule "${rule.name}"`], trace };
    }
    const buyer = rule.buyerId ? buyers.get(rule.buyerId) : undefined;
    const why = buyerUnavailability(buyer, ctx.now);
    if (why.length === 0 && buyer) {
      trace.push({ rule: rule.name, priority: rule.priority, matched: true, detail: `transfer to ${buyer.name}` });
      return { action: 'transfer', ruleId: rule.id, ruleName: rule.name, buyer, reasons: [`matched rule "${rule.name}"`, `${buyer.name} is available`], trace };
    }
    trace.push({ rule: rule.name, priority: rule.priority, matched: true, detail: `matched but blocked: ${why.join('; ')}` });
    blocked ??= { rule, why };
  }

  if (blocked) {
    return {
      action: blocked.rule.fallbackAction,
      ruleId: blocked.rule.id,
      ruleName: blocked.rule.name,
      buyer: null,
      reasons: [`matched rule "${blocked.rule.name}" but no buyer available`, ...blocked.why, `fallback: ${blocked.rule.fallbackAction}`],
      trace,
    };
  }
  return { action: 'callback', ruleId: null, ruleName: null, buyer: null, reasons: ['no routing rule matched; defaulting to callback'], trace };
}
