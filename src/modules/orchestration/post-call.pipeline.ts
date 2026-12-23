import { Client, Connection, WorkflowExecutionAlreadyStartedError } from '@temporalio/client';
import { NonRetryableError, errorMessage } from '../../shared/errors.js';
import type { Logger } from '../../shared/logger.js';
import type { InsightsService } from '../insights/insights.service.js';
import type { RecordingArchiver } from '../recording/recording-archiver.js';
import { callInsightsWorkflowId, recordingWorkflowId, type ArchiveRecordingInput, type CallInsightsInput } from './temporal/post-call.shared.js';

/**
 * Port: what happens after a call. The webhook and the finalizer only talk to this; whether the work runs as
 * durable Temporal workflows or in-process is an implementation detail. Notifications never throw: a post-call
 * problem must never break the call path.
 */
export interface PostCallPipeline {
  readonly recordingEnabled: boolean;
  readonly insightsEnabled: boolean;
  recordingCompleted(e: { recordingSid: string; callSessionId: string }): Promise<void>;
  callFinalized(e: { callSessionId: string }): Promise<void>;
  /** Operator re-run. */
  reanalyze(callSessionId: string): Promise<'started' | 'already_running'>;
  /** Operator retry of a failed archive. */
  rearchive(e: { recordingSid: string; callSessionId: string }): Promise<'started' | 'already_running'>;
  close(): Promise<void>;
}

interface Features {
  recordingEnabled: boolean;
  insightsEnabled: boolean;
  /** Only to mark the call as "analysis pending" the moment it ends, so the UI can say so. */
  insights: Pick<InsightsService, 'markPending'> | null;
}

/** Durable path: each unit of work is a Temporal workflow with its own retry policy and history. */
export class TemporalPostCallPipeline implements PostCallPipeline {
  readonly recordingEnabled: boolean;
  readonly insightsEnabled: boolean;
  private readonly connection: Connection;
  private readonly client: Client;

  constructor(
    private readonly s: { address: string; namespace: string; taskQueue: string },
    private readonly f: Features,
    private readonly logger: Logger,
  ) {
    this.recordingEnabled = f.recordingEnabled;
    this.insightsEnabled = f.insightsEnabled;
    this.connection = Connection.lazy({ address: s.address });
    this.client = new Client({ connection: this.connection, namespace: s.namespace });
  }

  private async start(type: 'archiveRecordingWorkflow' | 'callInsightsWorkflow', workflowId: string, arg: ArchiveRecordingInput | CallInsightsInput) {
    try {
      await this.client.workflow.start(type, {
        taskQueue: this.s.taskQueue, workflowId, args: [arg],
        workflowIdReusePolicy: 'ALLOW_DUPLICATE', // re-run allowed once the previous run closed; never two at once
      });
      return 'started' as const;
    } catch (err) {
      if (err instanceof WorkflowExecutionAlreadyStartedError) return 'already_running' as const;
      throw err;
    }
  }

  async recordingCompleted(e: { recordingSid: string; callSessionId: string }) {
    if (!this.recordingEnabled) return;
    await this.start('archiveRecordingWorkflow', recordingWorkflowId(e.recordingSid), e)
      .catch((err) => this.logger.error({ err, ...e }, 'could not start recording archive workflow'));
  }

  async callFinalized(e: { callSessionId: string }) {
    if (!this.insightsEnabled) return;
    try {
      await this.f.insights?.markPending(e.callSessionId);
      await this.start('callInsightsWorkflow', callInsightsWorkflowId(e.callSessionId), { callSessionId: e.callSessionId, force: false });
    } catch (err) {
      this.logger.error({ err, ...e }, 'could not start call insights workflow');
    }
  }

  async reanalyze(callSessionId: string) {
    await this.f.insights?.markPending(callSessionId);
    return this.start('callInsightsWorkflow', callInsightsWorkflowId(callSessionId), { callSessionId, force: true });
  }

  async rearchive(e: { recordingSid: string; callSessionId: string }) {
    return this.start('archiveRecordingWorkflow', recordingWorkflowId(e.recordingSid), e);
  }

  async close() {
    await this.connection.close().catch(() => undefined);
  }
}

/**
 * Fallback without Temporal (ORCHESTRATOR=legacy, tests): runs the same services in-process with a short retry.
 * Not durable: a restart mid-way leaves the row pending (the operator can re-run it from the UI).
 */
export class InlinePostCallPipeline implements PostCallPipeline {
  readonly recordingEnabled: boolean;
  readonly insightsEnabled: boolean;
  private readonly running = new Set<string>();

  constructor(
    private readonly d: { archiver: RecordingArchiver | null; insights: InsightsService | null; logger: Logger; retryDelaysMs?: number[] },
  ) {
    this.recordingEnabled = d.archiver != null;
    this.insightsEnabled = d.insights != null;
  }

  private run(key: string, work: () => Promise<unknown>, onFail: (reason: string) => Promise<void>): 'started' | 'already_running' {
    if (this.running.has(key)) return 'already_running';
    this.running.add(key);
    const delays = this.d.retryDelaysMs ?? [5_000, 30_000, 120_000];
    void (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await work();
          return;
        } catch (err) {
          if (err instanceof NonRetryableError || attempt >= delays.length) {
            await onFail(errorMessage(err)).catch(() => undefined);
            return;
          }
          await new Promise((r) => setTimeout(r, delays[attempt]));
        }
      }
    })()
      .catch((err) => this.d.logger.error({ err, key }, 'inline post-call task crashed'))
      .finally(() => this.running.delete(key));
    return 'started';
  }

  async recordingCompleted(e: { recordingSid: string; callSessionId: string }) {
    await this.rearchive(e);
  }

  async rearchive(e: { recordingSid: string; callSessionId: string }) {
    const a = this.d.archiver;
    if (!a) return 'already_running' as const;
    return this.run(`rec:${e.recordingSid}`, () => a.archive(e.recordingSid), (r) => a.markFailed(e.recordingSid, r));
  }

  async callFinalized(e: { callSessionId: string }) {
    if (!this.d.insights) return;
    await this.d.insights.markPending(e.callSessionId).catch(() => undefined);
    this.analyse(e.callSessionId, false);
  }

  async reanalyze(callSessionId: string) {
    await this.d.insights?.markPending(callSessionId);
    return this.analyse(callSessionId, true);
  }

  private analyse(callSessionId: string, force: boolean) {
    const s = this.d.insights;
    if (!s) return 'already_running' as const;
    return this.run(`ins:${callSessionId}`, () => s.analyze(callSessionId, { force }), (r) => s.markFailed(callSessionId, r));
  }

  async close() {}
}
