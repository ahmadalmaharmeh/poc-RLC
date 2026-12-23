/**
 * Contract between the workflow (deterministic sandbox), the activities and the client side.
 * This file is bundled INTO the workflow sandbox, so it may only import '@temporalio/workflow' and types.
 */
import { defineQuery, defineSignal } from '@temporalio/workflow';

/** One workflow per (campaign, lead) queue item. Starting a second one while it runs is rejected, which makes double-dialling impossible. */
export const leadCallWorkflowId = (queueItemId: string) => `lead-call-${queueItemId}`;

export interface LeadCallInput {
  queueItemId: string;
  /** manual = one immediate attempt ("call now"): never waits for a window and never retries later. */
  manual: boolean;
}

export type LeadCallPhase = 'planning' | 'waiting' | 'dialling' | 'in_call' | 'resolving' | 'done';

export interface AttemptRecord {
  attempt: number;
  callSessionId: string | null;
  placement: string;
  outcome: string | null;
  at: string;
}

export interface LeadCallState {
  phase: LeadCallPhase;
  manual: boolean;
  callSessionId: string | null;
  waitingUntil: string | null;
  waitReason: string | null;
  attempts: AttemptRecord[];
  result: LeadCallResult | null;
}

export interface LeadCallResult {
  /** Final queue status: completed | exhausted | cancelled | not_placed | stopped | skipped | ... */
  status: string;
  /** transferred | callback_requested | call_completed | no_answer | busy | outside_calling_window | ... */
  outcome: string | null;
  callSessionId: string | null;
}

/** Sent by the API/worker once a call is finalized (webhook + stream close). Wakes the workflow immediately. */
export const callFinalizedSignal = defineSignal<[{ callSessionId: string }]>('callFinalized');
/** Operator stop: no further attempts (a call already in progress is not hung up). */
export const stopSignal = defineSignal<[{ reason: string }]>('stop');
export const stateQuery = defineQuery<LeadCallState>('state');

// ---- activity contract (implemented in activities.ts) ----
export type Plan =
  | { action: 'dial'; awaitTimeoutSeconds: number }
  | { action: 'await'; callSessionId: string; awaitTimeoutSeconds: number }
  | { action: 'wait'; until: string; reason: 'not_due_yet' | 'outside_calling_window' | 'campaign_concurrency_limit' | 'campaign_paused' }
  | { action: 'stop'; status: string; reason: string };

export type Placement =
  | { status: 'placed'; callSessionId: string }
  | { status: 'failed'; callSessionId: string; reason: string }
  | { status: 'deferred'; reason: string }
  | { status: 'cancelled'; reason: string }
  | { status: 'skipped'; reason: string };

export interface QueueOutcome {
  status: string;
  attempts: number;
  lastOutcome: string | null;
  nextAttemptAt: string;
}

export interface LeadCallActivities {
  planAttempt(p: { queueItemId: string; manual: boolean }): Promise<Plan>;
  dial(p: { queueItemId: string; owner: string }): Promise<Placement>;
  resolveStuckCall(p: { callSessionId: string }): Promise<void>;
  readOutcome(p: { queueItemId: string }): Promise<QueueOutcome>;
  closeItem(p: { queueItemId: string; reason: string | null }): Promise<void>;
}
