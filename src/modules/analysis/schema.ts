import { z } from 'zod';
import { NEXT_ACTIONS, QUALIFICATION_OUTCOMES } from '../../domain/types.js';

/**
 * Contract for Claude's post-call output. Single source of truth: the same zod schema
 * validates responses AND is converted to the JSON Schema given to Bedrock as the tool input schema.
 */
export const callAnalysisSchema = z.object({
  call_outcome: z.enum(QUALIFICATION_OUTCOMES).describe("The model's own read of the call outcome (advisory only)."),
  customer_interested: z.boolean(),
  extracted_information: z.object({
    monthly_income: z.number().nonnegative().nullable().describe('Monthly income the customer stated; null if not stated.'),
    income_verified: z.boolean().describe('True only if a document/trusted source was actually verified during the call.'),
    proof_available: z.boolean().nullable().describe('Customer says they can provide proof; null if not discussed.'),
  }),
  rejection_reason_resolved: z.boolean(),
  missing_information: z.array(z.string()).max(10),
  follow_up_required: z.boolean(),
  recommended_next_action: z.enum(NEXT_ACTIONS),
  evidence: z
    .array(
      z.object({
        field: z.string().describe('Name of the extracted field, e.g. "monthly_income".'),
        quote: z.string().min(1).describe('Verbatim text copied from a USER message that supports the value.'),
      }),
    )
    .max(10),
  summary: z.string().min(1).max(600),
});

export type CallAnalysis = z.infer<typeof callAnalysisSchema>;

export const callAnalysisJsonSchema = z.toJSONSchema(callAnalysisSchema, { target: 'draft-7' }) as Record<string, unknown>;
