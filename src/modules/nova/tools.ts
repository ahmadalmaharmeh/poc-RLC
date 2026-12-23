import { z } from 'zod';
import type { NovaToolSpec } from './nova-session.js';
import type { ConversationContext } from './conversation-context.js';
import type { Lead } from '../../domain/types.js';
import { KNOWLEDGE_TOPICS, type KnowledgeService } from '../knowledge/knowledge.service.js';
import { INTENTS } from '../routing/routing-engine.js';
import type { RoutingService } from '../routing/routing.service.js';

/**
 * The ONLY tools the model may call. Arguments are untrusted: every call is schema-validated here
 * and applied through ConversationContext, never straight to protected lead fields.
 */
const confirmIdentity = z.object({ is_correct_person: z.boolean() });
const recordInfo = z.object({
  field: z.enum(['monthly_income', 'income_confirmed', 'proof_available', 'employment_status', 'preferred_callback_time']),
  value: z.string().min(1).max(120),
});
const lookupAnswer = z.object({
  topic: z.enum(KNOWLEDGE_TOPICS).describe('The closest topic for the customer question.'),
  question: z.string().min(1).max(300).describe("The customer's question in their own words."),
});
const routeToBuyer = z.object({
  intent: z.enum(INTENTS).describe('appeal_decision = thinks the decision is wrong / wants it reviewed or reconsidered; complaint = unhappy with the service; speak_to_agent = just wants a person; document_help; pricing_question; other.'),
  reason: z.string().min(1).max(200).describe('One short sentence: what the customer asked for.'),
});
const endCall = z.object({ reason: z.enum(['completed', 'not_interested', 'wrong_person', 'callback_requested']) });

const toJson = (s: z.ZodType) => {
  const { $schema: _omit, ...rest } = z.toJSONSchema(s, { target: 'draft-7' }) as Record<string, unknown>;
  return rest;
};

export const NOVA_TOOLS: NovaToolSpec[] = [
  {
    name: 'confirm_identity',
    description: 'Call only after the customer CLEARLY said whether they are the right person. A plain "hello" is not an answer: ask again instead.',
    inputSchema: toJson(confirmIdentity),
  },
  {
    name: 'record_customer_information',
    description:
      'Record a fact the customer clearly stated; if you are not sure what you heard, ask them to repeat instead of calling this. monthly_income: digits only, converted carefully ("eighteen hundred" = 1800, "two thousand" = 2000, "five k" = 5000, "fifteen hundred" = 1500). income_confirmed: "yes" once the customer confirmed the amount you read back. proof_available: "yes" or "no", ONLY as the answer to your proof-of-income question. employment_status: employed|self_employed|unemployed|other.',
    inputSchema: toJson(recordInfo),
  },
  {
    name: 'lookup_answer',
    description:
      'Look up the APPROVED answer to a customer question about requirements, documents, process, timing, privacy or appeals. ' +
      'Never answer such questions from your own knowledge: call this first and answer only from its result.',
    inputSchema: toJson(lookupAnswer),
  },
  {
    name: 'route_to_buyer',
    description:
      'Ask the system who should handle the customer. Call this when the customer asks for a person, wants to appeal or complain, ' +
      'or lookup_answer found nothing. The system decides whether to transfer the call live or arrange a callback.',
    inputSchema: toJson(routeToBuyer),
  },
  {
    name: 'end_call',
    description: 'End the call after you have said goodbye. Call this exactly once, at the very end.',
    inputSchema: toJson(endCall),
  },
];

export interface ToolOutcome {
  result: Record<string, unknown>;
  /** Persist this delta into call_sessions.collected_information. */
  collectedPatch?: Record<string, unknown>;
  endCall?: { reason: string };
  /** The routing engine decided on a live transfer; the runtime performs it once the assistant finishes speaking. */
  transfer?: { decisionId: string; buyerName: string; displayName: string; phoneE164: string };
}

export interface ToolDeps {
  callSessionId: string;
  lead: Lead;
  /** Knowledge answers are scoped to this campaign's selection. */
  campaignId?: string | null;
  knowledge: Pick<KnowledgeService, 'answer'>;
  routing: Pick<RoutingService, 'decide'>;
}

export class ToolExecutor {
  constructor(
    private readonly ctx: ConversationContext,
    private readonly deps?: ToolDeps,
  ) {}

  async execute(name: string, input: unknown): Promise<ToolOutcome> {
    switch (name) {
      case 'confirm_identity': {
        const p = confirmIdentity.safeParse(input);
        if (!p.success) return invalid(p.error);
        // Persisted so reports can measure the funnel (reached -> right person -> ...).
        return { result: this.ctx.confirmIdentity(p.data.is_correct_person), collectedPatch: { identity_confirmed: p.data.is_correct_person } };
      }
      case 'record_customer_information': {
        const p = recordInfo.safeParse(input);
        if (!p.success) return invalid(p.error);
        const res = this.ctx.record(p.data.field, p.data.value);
        return res.accepted
          ? {
              result: res.result,
              // A rejected read-back also withdraws the mis-heard amount from the persisted record.
              collectedPatch: p.data.field === 'income_confirmed' && res.normalized === false
                ? { income_confirmed: false, monthly_income: null }
                : { [p.data.field]: res.normalized },
            }
          : { result: res.result };
      }
      case 'lookup_answer': {
        const p = lookupAnswer.safeParse(input);
        if (!p.success) return invalid(p.error);
        if (!this.deps) return unavailable();
        const hit = await this.deps.knowledge.answer({ topic: p.data.topic, question: p.data.question, lead: this.deps.lead, campaignId: this.deps.campaignId ?? null });
        if (!hit) {
          return {
            result: {
              ok: true, found: false,
              next_step: 'You have no approved answer for this. Do NOT guess. Say you will connect them with a specialist, then call route_to_buyer.',
            },
          };
        }
        return {
          result: {
            ok: true, found: true, approved_answer: hit.text,
            next_step: `Answer the customer using ONLY the approved_answer above, in one or two short spoken sentences. Then continue: ${this.ctx.nextStep()}`,
          },
        };
      }
      case 'route_to_buyer': {
        const p = routeToBuyer.safeParse(input);
        if (!p.success) return invalid(p.error);
        if (!this.deps) return unavailable();
        const income = typeof this.ctx.collected['monthly_income'] === 'number' ? (this.ctx.collected['monthly_income'] as number) : null;
        const { decisionId, decision } = await this.deps.routing.decide({
          callSessionId: this.deps.callSessionId, lead: this.deps.lead, intent: p.data.intent, reason: p.data.reason, income, campaignId: this.deps.campaignId ?? null,
        });
        if (decision.action === 'transfer' && decision.buyer?.phoneE164) {
          return {
            result: {
              ok: true, action: 'transfer', specialist: decision.buyer.displayName,
              next_step: `Tell the customer, in one short sentence, that you are connecting them to ${decision.buyer.displayName} now and it will take a moment. Then stop talking. Do NOT call end_call.`,
            },
            transfer: { decisionId, buyerName: decision.buyer.name, displayName: decision.buyer.displayName, phoneE164: decision.buyer.phoneE164 },
          };
        }
        if (decision.action === 'handled_by_ai') {
          return { result: { ok: true, action: 'handled_by_ai', next_step: 'No specialist is needed. Keep helping the customer yourself using lookup_answer.' } };
        }
        return {
          result: {
            ok: true, action: 'callback',
            next_step: 'No specialist is available right now. Tell the customer a specialist will call them back within one business day, thank them, say goodbye, then call end_call with reason callback_requested.',
          },
          collectedPatch: { callback_requested: true },
        };
      }
      case 'end_call': {
        const p = endCall.safeParse(input);
        if (!p.success) return invalid(p.error);
        return { result: { ok: true }, endCall: { reason: p.data.reason }, collectedPatch: { end_reason: p.data.reason } };
      }
      default:
        return { result: { ok: false, error: `unknown tool ${name}` } };
    }
  }
}

const invalid = (err: z.ZodError): ToolOutcome => ({
  result: { ok: false, error: 'invalid_arguments', details: err.issues.map((i) => i.message).slice(0, 3) },
});
const unavailable = (): ToolOutcome => ({ result: { ok: false, error: 'tool_unavailable' } });
