import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DefaultLogger, NativeConnection, Runtime, Worker } from '@temporalio/worker';
import type { Pool } from '../../../db/pool.js';
import type { Logger } from '../../../shared/logger.js';
import type { CallOrchestrator } from '../orchestrator.js';
import { createActivities, type ActivityDeps } from './activities.js';
import { createPostCallActivities, type PostCallActivityDeps } from './post-call.activities.js';

export interface TemporalWorkerOptions {
  address: string;
  namespace: string;
  taskQueue: string;
  /** How often pending queue items without a workflow are handed to Temporal (self-healing). */
  reconcileIntervalMs?: number;
  /** false: never auto-start workflows for pending items (nothing is dialled unless the API asks). */
  reconcile?: boolean;
}

/** Dev runs TypeScript sources (tsx), production runs dist/*.js: bundle whichever exists. */
function workflowsPath(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const found = ['workflows.ts', 'workflows.js'].map((f) => join(here, f)).find((p) => existsSync(p));
  if (!found) throw new Error(`workflows module not found next to ${here}`);
  return found;
}

/**
 * Runs the Temporal worker (workflow sandbox + activities) and a reconciler that hands every `pending` queue item
 * of an active campaign to a workflow. Starting an already-running workflow is a no-op, so reconciling is idempotent.
 */
export async function startTemporalWorker(
  o: TemporalWorkerOptions,
  deps: ActivityDeps & PostCallActivityDeps & { orchestrator: CallOrchestrator },
): Promise<{ stop(): Promise<void> }> {
  // Heartbeats let the server list this worker (Web UI "Workers" page) and spot a dead one quickly.
  Runtime.install({ logger: new DefaultLogger('WARN'), workerHeartbeatInterval: '10s' });
  const connection = await NativeConnection.connect({ address: o.address });
  const worker = await Worker.create({
    connection,
    namespace: o.namespace,
    taskQueue: o.taskQueue,
    workflowsPath: workflowsPath(),
    activities: { ...createActivities(deps), ...createPostCallActivities(deps) },
    maxConcurrentActivityTaskExecutions: 20,
  });
  const running = worker.run();
  deps.logger.info({ taskQueue: o.taskQueue, namespace: o.namespace }, 'temporal worker started');

  const reconcile = () => reconcilePending(deps.pool, deps.orchestrator, deps.logger);
  let timer: NodeJS.Timeout | undefined;
  if (o.reconcile !== false) {
    await reconcile();
    timer = setInterval(() => void reconcile(), o.reconcileIntervalMs ?? 60_000);
  } else {
    deps.logger.warn('TEMPORAL_RECONCILE=false: pending queue items are NOT picked up automatically');
  }

  return {
    async stop() {
      clearInterval(timer);
      worker.shutdown();
      await running.catch(() => undefined);
      await connection.close();
    },
  };
}

export async function reconcilePending(pool: Pool, orchestrator: CallOrchestrator, logger: Logger): Promise<void> {
  try {
    const { rows } = await pool.query<{ id: string }>(
      `SELECT q.id FROM call_queue_items q JOIN call_batches b ON b.id = q.batch_id AND b.status = 'active'
        WHERE q.status = 'pending' ORDER BY q.next_attempt_at_utc LIMIT 500`,
    );
    if (rows.length === 0) return;
    const r = await orchestrator.schedule(rows.map((x) => x.id));
    if (r.started) logger.info(r, 'reconciler handed pending queue items to Temporal');
  } catch (err) {
    logger.error({ err }, 'reconcile failed');
  }
}
