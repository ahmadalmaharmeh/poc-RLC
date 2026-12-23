export const CALL_STATUSES = ['initiated', 'ringing', 'in_progress', 'completed', 'no_answer', 'busy', 'failed', 'cancelled'] as const;
export type CallStatus = (typeof CALL_STATUSES)[number];

export const TERMINAL_CALL_STATUSES: readonly CallStatus[] = ['completed', 'no_answer', 'busy', 'failed', 'cancelled'];
export const isTerminalCallStatus = (s: CallStatus) => TERMINAL_CALL_STATUSES.includes(s);

/** Monotonic ordering: out-of-order provider callbacks can never move a call backwards. */
const RANK: Record<CallStatus, number> = {
  initiated: 0,
  ringing: 1,
  in_progress: 2,
  completed: 3,
  no_answer: 3,
  busy: 3,
  failed: 3,
  cancelled: 3,
};
export const canTransition = (from: CallStatus, to: CallStatus) => RANK[to] > RANK[from];

export type AnalysisStatus = 'pending' | 'processing' | 'completed' | 'retrying' | 'failed';
export type RecordingStatus = 'pending' | 'stored' | 'failed';

export const QUALIFICATION_OUTCOMES = [
  'potentially_qualified',
  'still_rejected',
  'follow_up_required',
  'requires_verification',
  'not_interested',
  'insufficient_information',
] as const;
export type QualificationOutcome = (typeof QUALIFICATION_OUTCOMES)[number];

export const NEXT_ACTIONS = ['request_income_proof', 'schedule_follow_up', 'resubmit_for_review', 'close_lead', 'none'] as const;
export type NextAction = (typeof NEXT_ACTIONS)[number];

export type Speaker = 'USER' | 'ASSISTANT';
export interface TranscriptLine {
  sequence: number;
  speaker: Speaker;
  text: string;
  occurredAt: Date;
}

export interface Lead {
  id: string;
  buyerId: string | null;
  firstName: string;
  fullName: string;
  phoneE164: string;
  locale: string;
  timezone: string;
  /** State / province / region, used for local-presence caller ID. */
  region: string | null;
  country: string | null;
  rejectionCode: string;
  rejectionReason: string;
  rejectionCriteria: Record<string, unknown>;
  reportedData: Record<string, unknown>;
  doNotCall: boolean;
}
