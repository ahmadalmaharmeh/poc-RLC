import { z } from 'zod';

/**
 * Contract for the AI call insights. The model fills it through a single tool call whose input schema is generated
 * from this file, and the result is parsed against it again before anything is stored: the model output is untrusted.
 * Quotes must be copied verbatim from the transcript; the evidence validator checks every one of them.
 */
const quote = z.string().max(400).describe('Verbatim excerpt copied from ONE transcript line. Never paraphrase.');
const score = z.number().int().min(1).max(5);

export const SCORECARD_CRITERIA = [
  'opening_and_identity',
  'purpose_clarity',
  'listening_and_empathy',
  'objection_handling',
  'accuracy_and_compliance',
  'closing_and_next_steps',
] as const;

export const OUTCOMES = [
  'transferred_to_specialist', 'callback_scheduled', 'information_collected', 'reconsideration_possible',
  'not_interested', 'needs_follow_up', 'wrong_person', 'voicemail_or_no_conversation', 'do_not_call_requested', 'other',
] as const;

export const callInsightsSchema = z.object({
  headline: z.string().min(5).max(140).describe('One line an operator can scan: who, what happened, result. No filler.'),
  summary: z.string().min(20).max(1200).describe('3-5 sentences, past tense, neutral, factual. What the customer wanted, what the agent did, how it ended.'),
  outcome: z.object({
    result: z.enum(OUTCOMES),
    detail: z.string().max(300).describe('One sentence explaining the outcome.'),
  }),
  customer: z.object({
    sentiment: z.enum(['positive', 'neutral', 'negative', 'mixed']).describe('Overall customer sentiment across the call.'),
    sentiment_trend: z.enum(['improving', 'stable', 'declining']).describe('How sentiment moved from the start to the end of the call.'),
    interest_level: z.enum(['high', 'medium', 'low', 'none', 'unknown']),
    sentiment_evidence: quote.nullable(),
  }),
  key_points: z.array(z.string().max(220)).max(6).describe('Most important facts or moments, most important first.'),
  customer_needs: z.array(z.object({ need: z.string().max(200), addressed: z.boolean() })).max(5),
  objections: z
    .array(z.object({
      objection: z.string().max(200),
      handling: z.enum(['resolved', 'partially_resolved', 'unresolved']),
      quote: quote.nullable(),
    }))
    .max(5),
  facts: z
    .array(z.object({
      label: z.string().max(60).describe('Short snake_case name, e.g. monthly_income, employer, preferred_callback_time.'),
      value: z.string().max(200).describe('Exactly what the customer said, normalised only for readability.'),
      quote: quote.nullable(),
    }))
    .max(10)
    .describe('Facts stated BY THE CUSTOMER. Never infer or round.'),
  next_actions: z
    .array(z.object({
      action: z.string().max(200),
      owner: z.enum(['sales_team', 'underwriting', 'specialist', 'customer', 'ai_follow_up']),
      priority: z.enum(['high', 'medium', 'low']),
      due: z.string().max(80).nullable().describe('When, only if stated in the call (e.g. "tomorrow after 5pm"); otherwise null.'),
    }))
    .max(5),
  agent_scorecard: z
    .array(z.object({ criterion: z.enum(SCORECARD_CRITERIA), score, note: z.string().max(240) }))
    .min(1)
    .max(SCORECARD_CRITERIA.length)
    .describe('Score the AI agent 1 (poor) to 5 (excellent) on each criterion that applies; skip criteria the call never reached.'),
  compliance_flags: z
    .array(z.object({
      type: z.enum([
        'disclosed_before_identity_check', 'misleading_statement', 'pressure_tactics', 'ignored_opt_out',
        'sensitive_data_overshared', 'off_script_promise', 'other',
      ]),
      severity: z.enum(['low', 'medium', 'high']),
      detail: z.string().max(300),
      quote: quote.nullable(),
    }))
    .max(5)
    .describe('Only real issues with evidence. Empty array when the call was clean.'),
  coaching_tips: z.array(z.string().max(220)).max(3).describe('Concrete improvements for the agent prompt or script.'),
});
export type CallInsights = z.infer<typeof callInsightsSchema>;

export const callInsightsJsonSchema = z.toJSONSchema(callInsightsSchema, { target: 'draft-7' }) as Record<string, unknown>;

/** What is stored and served: the model output after evidence validation, with verification marks. */
export type VerifiedInsights = CallInsights & {
  evidence: { checked: number; verified: number };
};
