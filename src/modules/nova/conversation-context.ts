import type { Lead } from '../../domain/types.js';

export type Phase = 'identity_confirmation' | 'discovery' | 'income_confirmation' | 'verification' | 'closing';

const EMPLOYMENT = new Set(['employed', 'self_employed', 'unemployed', 'other']);

/**
 * Authoritative in-call state. Nova is told what to do next through tool results;
 * it is never the source of truth for what was collected or what is allowed.
 */
export class ConversationContext {
  phase: Phase = 'identity_confirmation';
  readonly collected: Record<string, unknown> = {};
  /** Customer turns heard so far (fed by the runtime from transcripts). */
  private userTurns = 0;
  /** userTurns at the moment the proof question became due: an answer must come from a LATER customer turn. */
  private proofAskedAtTurn: number | null = null;

  constructor(private readonly lead: Lead) {}

  /** Called for every customer utterance, so facts can only be recorded from answers the customer actually gave. */
  noteUserTurn(): void {
    this.userTurns++;
  }

  confirmIdentity(isCorrectPerson: boolean): Record<string, unknown> {
    if (!isCorrectPerson) {
      this.phase = 'closing';
      return { ok: true, next_step: 'Apologise briefly for the interruption, do not share any details, say goodbye and call end_call with reason wrong_person.' };
    }
    this.phase = 'discovery';
    return { ok: true, next_step: this.nextStep() };
  }

  record(field: string, raw: string): { accepted: boolean; normalized?: unknown; result: Record<string, unknown> } {
    let normalized: unknown;
    switch (field) {
      case 'monthly_income': {
        const n = Number(raw.replace(/[^\d.]/g, ''));
        if (!Number.isFinite(n) || n <= 0 || n > 10_000_000) {
          return { accepted: false, result: { ok: false, error: 'monthly_income must be a positive number; ask the customer to repeat it' } };
        }
        normalized = n;
        break;
      }
      case 'employment_status': {
        const v = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
        if (!EMPLOYMENT.has(v)) return { accepted: false, result: { ok: false, error: 'unsupported employment_status' } };
        normalized = v;
        break;
      }
      case 'income_confirmed': {
        if (this.phase !== 'income_confirmation') {
          return { accepted: false, result: { ok: false, error: 'no_income_to_confirm', next_step: this.nextStep() } };
        }
        if (!/^(y|yes|true)/i.test(raw.trim())) {
          delete this.collected['monthly_income'];
          this.phase = 'discovery';
          return { accepted: true, normalized: false, result: { ok: true, next_step: 'Apologise briefly and ask them to say their monthly income again.' } };
        }
        this.phase = 'verification';
        this.proofAskedAtTurn = this.userTurns;
        return { accepted: true, normalized: true, result: { ok: true, recorded: { income_confirmed: true }, next_step: this.nextStep() } };
      }
      case 'proof_available':
        // The model must not reuse an earlier "yes" (e.g. the income confirmation) as the answer to a question it never asked.
        if (this.phase !== 'verification' || this.proofAskedAtTurn === null || this.userTurns <= this.proofAskedAtTurn) {
          return {
            accepted: false,
            result: {
              ok: false, error: 'proof_question_not_answered_yet',
              next_step: this.phase === 'verification'
                ? 'You have not asked about proof of income yet. Ask it now and wait for their answer before recording proof_available.'
                : this.nextStep(),
            },
          };
        }
        normalized = /^(y|yes|true)/i.test(raw.trim());
        break;
      default:
        normalized = raw.trim();
    }
    this.collected[field] = normalized;
    if (field === 'monthly_income' && (this.phase === 'discovery' || this.phase === 'income_confirmation')) this.phase = 'income_confirmation';
    if (field === 'proof_available' && this.phase === 'verification') this.phase = 'closing';
    return { accepted: true, normalized, result: { ok: true, recorded: { [field]: normalized }, next_step: this.nextStep() } };
  }

  /** The single next instruction handed back to the model through each tool result. */
  nextStep(): string {
    switch (this.phase) {
      case 'identity_confirmation':
        return `Confirm you are speaking with ${this.lead.firstName}.`;
      case 'discovery':
        return 'In one short turn, mention the reason in a few words and ask what their current monthly income is. Record it with record_customer_information only once you clearly heard a number.';
      case 'income_confirmation':
        // Read-back is its own turn: one question per turn keeps the call crisp and catches mis-heard numbers.
        return `Read the amount back and ask ONLY that, e.g. "Just to confirm, ${String(this.collected['monthly_income'])} per month?", then wait. ` +
          'If they confirm, record income_confirmed = yes. If they give a different amount, record the corrected monthly_income.';
      case 'verification':
        return 'Ask whether they could provide proof of income, such as a payslip or salary certificate, and record the answer as proof_available. Do not promise any approval.';
      case 'closing':
        return 'Briefly thank them and say the team will review it and follow up. Ask if there is anything else you can help with. If not, say goodbye and call end_call with reason completed.';
    }
  }
}
