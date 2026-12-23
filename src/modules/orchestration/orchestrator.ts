/**
 * Port: who drives a lead's call lifecycle (when to dial, waiting for the window, retries, timeouts).
 * The API and the finalizer only talk to this interface; Temporal or the legacy DB scheduler sit behind it.
 */
export type CallNowOutcome =
  | { status: 'placed'; callSessionId: string; twilioCallSid: string | null; queueItemId: string; workflowId: string | null }
  | { status: 'not_placed'; reason: string; queueItemId: string; details?: Record<string, unknown> }
  | { status: 'busy'; reason: string; queueItemId: string | null; workflowId: string | null };

export interface OrchestrationView {
  engine: 'temporal';
  workflowId: string;
  runId: string;
  status: string;
  startTime: string | null;
  closeTime: string | null;
  uiUrl: string;
  state: unknown;
}

export interface CallOrchestrator {
  readonly kind: 'temporal' | 'legacy';
  /** Dial one lead right now (one attempt, never retried later). */
  callNow(p: { campaignId: string; leadId: string }): Promise<CallNowOutcome>;
  /** Hand queued items to the orchestrator (the batch path). */
  schedule(queueItemIds: string[]): Promise<{ started: number; alreadyRunning: number }>;
  /** Stop future attempts for an item (a call in progress is not hung up). */
  stop(queueItemId: string, reason: string): Promise<boolean>;
  /** Live orchestration state for an item, if the engine exposes one. */
  describe(queueItemId: string): Promise<OrchestrationView | null>;
  /** A call was finalized: wake whoever is waiting on it. Must never throw. */
  callFinalized(e: { queueItemId: string; callSessionId: string }): Promise<void>;
  close(): Promise<void>;
}
