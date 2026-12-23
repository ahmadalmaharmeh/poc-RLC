import type { Lead, NextAction, QualificationOutcome } from '../../domain/types.js';
import type { CallAnalysis } from '../analysis/schema.js';
import type { ValidationFlag } from '../analysis/semantic-validator.js';

export interface QualificationInput {
  lead: Lead;
  analysis: CallAnalysis;
  flags: ValidationFlag[];
  now: Date;
}

export type QueueDisposition = 'completed' | 'follow_up' | 'closed';

export interface QualificationDecision {
  status: QualificationOutcome;
  rejectionReasonResolved: boolean;
  verificationRequired: boolean;
  nextAction: NextAction;
  queueDisposition: QueueDisposition;
  followUpAt: Date | null;
  ruleId: string;
  reasons: string[];
}

/** A rule owns the deterministic decision for one rejection code. */
export interface QualificationRule {
  readonly id: string;
  readonly rejectionCode: string;
  evaluate(input: QualificationInput): QualificationDecision;
}
