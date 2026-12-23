import type { TranscriptLine } from '../../domain/types.js';
import type { CallAnalysis } from './schema.js';

export type ValidationFlag =
  | 'income_not_grounded_in_transcript'
  | 'income_marked_verified_without_evidence'
  | 'outcome_contradicts_interest';

// Case/punctuation-insensitive; "1,800" and "1800" compare equal (thousands separators are stripped first).
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/[\s,.!?'"]+/g, ' ')
    .trim();

/**
 * Syntactic validity (zod) is not enough: the model can return well-formed but unsupported facts.
 * Every extracted value must be backed by a verbatim quote from a USER turn — an LLM-hallucination
 * and prompt-injection guard. Flags don't fail the job; the qualification engine downgrades flagged facts.
 */
export function validateSemantics(analysis: CallAnalysis, transcript: TranscriptLine[], toolRecorded: Record<string, unknown> = {}): ValidationFlag[] {
  const flags: ValidationFlag[] = [];
  const userText = norm(transcript.filter((l) => l.speaker === 'USER').map((l) => l.text).join(' | '));
  const quotedFor = (field: string) =>
    analysis.evidence.filter((e) => e.field === field).some((e) => userText.includes(norm(e.quote)));

  const income = analysis.extracted_information.monthly_income;
  if (income !== null) {
    const recordedByTool = Number(toolRecorded['monthly_income']) === income;
    if (!quotedFor('monthly_income') && !recordedByTool) flags.push('income_not_grounded_in_transcript');
  }
  if (analysis.extracted_information.income_verified && !quotedFor('income_verified')) {
    flags.push('income_marked_verified_without_evidence');
  }
  if (!analysis.customer_interested && analysis.call_outcome === 'potentially_qualified') {
    flags.push('outcome_contradicts_interest');
  }
  return flags;
}
