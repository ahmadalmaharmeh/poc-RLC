import { incomeRule } from './rules/income.rule.js';
import type { QualificationDecision, QualificationInput, QualificationRule } from './types.js';

export class QualificationEngine {
  private readonly rules = new Map<string, QualificationRule>();

  constructor(rules: QualificationRule[] = [incomeRule]) {
    for (const r of rules) this.rules.set(r.rejectionCode, r);
  }

  evaluate(input: QualificationInput): QualificationDecision {
    const rule = this.rules.get(input.lead.rejectionCode);
    if (!rule) {
      return {
        status: 'insufficient_information',
        rejectionReasonResolved: false,
        verificationRequired: false,
        nextAction: 'none',
        queueDisposition: 'completed',
        followUpAt: null,
        ruleId: 'no_rule',
        reasons: [`no qualification rule registered for ${input.lead.rejectionCode}`],
      };
    }
    return rule.evaluate(input);
  }
}
