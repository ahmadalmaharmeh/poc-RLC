import { Client, Connection, WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError } from '@temporalio/client';
import type { Pool } from '../../../db/pool.js';
import type { Logger } from '../../../shared/logger.js';
import type { CallSessionRepository } from '../../calls/call-session.repository.js';
import type { QueueRepository } from '../../scheduler/queue.repository.js';
import type { CallNowOutcome, CallOrchestrator, OrchestrationView } from '../orchestrator.js';
import { callFinalizedSignal, leadCallWorkflowId, stateQuery, stopSignal, type LeadCallInput, type LeadCallState } from './shared.js';
import type { leadCallWorkflow } from './workflows.js';

export interface TemporalSettings {
  address: string;
  namespace: string;
  taskQueue: string;
  uiUrl: string;
  /** How long "call now" waits for the workflow to place the call before giving up. */
  callNowTimeoutMs?: number;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Client side of the Temporal orchestration: starts, signals, stops and inspects lead-call workflows. */
export class TemporalOrchestrator implements CallOrchestrator {
  readonly kind = 'temporal' as const;
  private readonly connection: Connection;
  private readonly client: Client;

  constructor(
    private readonly s: TemporalSettings,
    private readonly pool: Pool,
    private readonly queue: QueueRepository,
    private readonly sessions: CallSessionRepository,
    private readonly logger: Logger,
  ) {
    // Lazy: the API boots (and keeps serving calls in progress) even if Temporal is briefly unavailable.
    this.connection = Connection.lazy({ address: s.address });
    this.client = new Client({ connection: this.connection, namespace: s.namespace });
  }

  private start(input: LeadCallInput) {
    return this.client.workflow.start<typeof leadCallWorkflow>('leadCallWorkflow', {
      taskQueue: this.s.taskQueue,
      workflowId: leadCallWorkflowId(input.queueItemId),
      args: [input],
      // A closed workflow id may be reused (requeue / call again); a running one may not (no double-dialling).
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      memo: { queueItemId: input.queueItemId, manual: input.manual },
    });
  }

  uiLink(workflowId: string): string {
    return `${this.s.uiUrl.replace(/\/$/, '')}/namespaces/${this.s.namespace}/workflows/${encodeURIComponent(workflowId)}`;
  }

  async callNow(p: { campaignId: string; leadId: string }): Promise<CallNowOutcome> {
    const item = await this.queue.upsertPending(this.pool, p.campaignId, p.leadId);
    if (!item) return { status: 'busy', reason: 'call_in_progress', queueItemId: null, workflowId: null };
    const workflowId = leadCallWorkflowId(item.id);

    let handle;
    try {
      handle = await this.start({ queueItemId: item.id, manual: true });
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) {
        return { status: 'busy', reason: 'workflow_already_running', queueItemId: item.id, workflowId };
      }
      throw err;
    }

    // The workflow places the call within ~1 s; wait for it so the caller gets a callSessionId back.
    const deadline = Date.now() + (this.s.callNowTimeoutMs ?? 20_000);
    while (Date.now() < deadline) {
      const state = await handle.query(stateQuery).catch(() => null as LeadCallState | null);
      const attempt = state?.attempts.at(-1);
      if (attempt?.placement === 'placed' && attempt.callSessionId) {
        const session = await this.sessions.getById(this.pool, attempt.callSessionId);
        return { status: 'placed', callSessionId: attempt.callSessionId, twilioCallSid: session?.twilioCallSid ?? null, queueItemId: item.id, workflowId };
      }
      if (attempt) {
        return { status: 'not_placed', reason: attempt.outcome ?? attempt.placement, queueItemId: item.id, details: { workflowId, callSessionId: attempt.callSessionId } };
      }
      if (state?.phase === 'done') {
        return { status: 'not_placed', reason: state.result?.outcome ?? 'not_placed', queueItemId: item.id, details: { workflowId, result: state.result } };
      }
      await sleep(250);
    }

    // No worker picked it up in time. Never leave it to dial later by surprise: kill it and release the item.
    await handle.terminate('call-now timed out waiting for a worker').catch(() => undefined);
    await this.pool.query(
      `UPDATE call_queue_items SET status = 'cancelled', last_outcome = 'manual_dial_orchestrator_timeout', updated_at = now() WHERE id = $1 AND status = 'pending'`,
      [item.id],
    );
    return { status: 'not_placed', reason: 'orchestrator_timeout', queueItemId: item.id, details: { workflowId, hint: 'Is the worker running? npm run dev:worker' } };
  }

  async schedule(queueItemIds: string[]) {
    let started = 0;
    let alreadyRunning = 0;
    for (const queueItemId of queueItemIds) {
      try {
        await this.start({ queueItemId, manual: false });
        started++;
      } catch (err) {
        if (err instanceof WorkflowExecutionAlreadyStartedError) alreadyRunning++;
        else throw err;
      }
    }
    return { started, alreadyRunning };
  }

  async stop(queueItemId: string, reason: string): Promise<boolean> {
    try {
      const handle = this.client.workflow.getHandle(leadCallWorkflowId(queueItemId));
      const d = await handle.describe();
      if (d.status.name !== 'RUNNING') return false;
      await handle.signal(stopSignal, { reason });
      return true;
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) return false;
      throw err;
    }
  }

  async describe(queueItemId: string): Promise<OrchestrationView | null> {
    const workflowId = leadCallWorkflowId(queueItemId);
    try {
      const handle = this.client.workflow.getHandle(workflowId);
      const d = await handle.describe();
      const state = await handle.query(stateQuery).catch(() => null);
      return {
        engine: 'temporal', workflowId, runId: d.runId, status: d.status.name,
        startTime: d.startTime?.toISOString() ?? null, closeTime: d.closeTime?.toISOString() ?? null,
        uiUrl: this.uiLink(workflowId), state,
      };
    } catch (err) {
      if (err instanceof WorkflowNotFoundError) return null;
      throw err;
    }
  }

  async callFinalized(e: { queueItemId: string; callSessionId: string }): Promise<void> {
    try {
      await this.client.workflow.getHandle(leadCallWorkflowId(e.queueItemId)).signal(callFinalizedSignal, { callSessionId: e.callSessionId });
    } catch (err) {
      // Not found = a call not driven by a workflow. Anything else: the workflow's deadline settles it anyway.
      if (!(err instanceof WorkflowNotFoundError)) this.logger.warn({ err, ...e }, 'could not signal call finalization to Temporal');
    }
  }

  async close(): Promise<void> {
    await this.connection.close().catch(() => undefined);
  }
}
