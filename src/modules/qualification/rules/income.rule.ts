import { z } from 'zod';
import type { QualificationDecision, QualificationInput, QualificationRule } from '../types.js';

const criteriaSchema = z.object({ required_monthly_income: z.number().positive() });
const DAY_MS = 86_400_000;

const RULE_ID = 'income_below_requirement.v1';

/**
 * "Income below requirement" rule. The model supplies facts; this code decides.
 * Business invariants:
 *  - the AI alone can never move a lead past `potentially_qualified`;
 *  - an unverified claim never counts as resolved;
 *  - a claim without transcript evidence is ignored.
 */
export const incomeRule: QualificationRule = {
  id: RULE_ID,
  rejectionCode: 'INCOME_BELOW_REQUIREMENT',

  evaluate({ lead, analysis, flags, now }: QualificationInput): QualificationDecision {
    const reasons: string[] = [];
    const decide = (
      d: Pick<QualificationDecision, 'status' | 'nextAction'> & Partial<QualificationDecision>,
    ): QualificationDecision => ({
      rejectionReasonResolved: false,
      verificationRequired: false,
      queueDisposition: 'completed',
      followUpAt: null,
      ruleId: RULE_ID,
      reasons,
      ...d,
    });

    if (!analysis.customer_interested) {
      reasons.push('customer declined further engagement');
      return decide({ status: 'not_interested', nextAction: 'close_lead', queueDisposition: 'closed' });
    }

    const criteria = criteriaSchema.safeParse(lead.rejectionCriteria);
    if (!criteria.success) {
      reasons.push('lead has no usable rejection criteria; manual review');
      return decide({ status: 'insufficient_information', nextAction: 'none' });
    }
    const required = criteria.data.required_monthly_income;

    const claimed = analysis.extracted_information.monthly_income;
    if (claimed === null || flags.includes('income_not_grounded_in_transcript')) {
      reasons.push(claimed === null ? 'no income stated' : 'stated income not supported by transcript evidence');
      const callback = analysis.follow_up_required;
      return decide({
        status: callback ? 'follow_up_required' : 'insufficient_information',
        nextAction: callback ? 'schedule_follow_up' : 'none',
        queueDisposition: callback ? 'follow_up' : 'completed',
        followUpAt: callback ? new Date(now.getTime() + 2 * DAY_MS) : null,
      });
    }

    if (claimed < required) {
      reasons.push(`stated income ${claimed} < required ${required}`);
      return decide({ status: 'still_rejected', nextAction: 'close_lead', queueDisposition: 'closed' });
    }

    const verified = analysis.extracted_information.income_verified && !flags.includes('income_marked_verified_without_evidence');
    if (verified) {
      reasons.push(`income ${claimed} >= ${required} and verified`);
      return decide({ status: 'potentially_qualified', nextAction: 'resubmit_for_review', rejectionReasonResolved: true });
    }

    reasons.push(`income ${claimed} >= ${required} but unverified`);
    return decide({
      status: 'requires_verification',
      nextAction: 'request_income_proof',
      verificationRequired: true,
      queueDisposition: 'follow_up',
      followUpAt: new Date(now.getTime() + 3 * DAY_MS),
    });
  },
};
