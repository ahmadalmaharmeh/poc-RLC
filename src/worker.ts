import { loadConfig } from './config/env.js';
import { hydrateEnvFromSecretsManager } from './config/secrets.js';

await hydrateEnvFromSecretsManager();
const cfg = loadConfig();

const { buildContainer } = await import('./container.js');
const { migrate } = await import('./db/migrate.js');
const { CallScheduler } = await import('./modules/scheduler/scheduler.js');
const { Sweepers } = await import('./modules/calls/sweepers.js');
const { SqsConsumer } = await import('./infra/queue/sqs-consumer.js');

const c = buildContainer(cfg);
await migrate(c.pool);

// Exactly ONE engine dials: Temporal workflows, or the legacy DB-polling scheduler. Never both.
const scheduler =
  cfg.ORCHESTRATOR === 'legacy'
    ? new CallScheduler(c.pool, c.queue, c.dispatcher, c.logger, {
        instanceId: cfg.INSTANCE_ID,
        intervalMs: cfg.SCHEDULER_INTERVAL_MS,
        batchSize: cfg.SCHEDULER_BATCH_SIZE,
        leaseSeconds: cfg.QUEUE_LEASE_SECONDS,
      })
    : null;
const temporal =
  cfg.ORCHESTRATOR === 'temporal'
    ? await (await import('./modules/orchestration/temporal/temporal-worker.js')).startTemporalWorker(
        { address: cfg.TEMPORAL_ADDRESS, namespace: cfg.TEMPORAL_NAMESPACE, taskQueue: cfg.TEMPORAL_TASK_QUEUE, reconcile: cfg.TEMPORAL_RECONCILE },
        {
          pool: c.pool, queue: c.queue, leads: c.leads, sessions: c.sessions, dispatcher: c.dispatcher,
          statusService: c.statusService, finalizer: c.finalizer, logger: c.logger, graceSeconds: cfg.FINALIZE_GRACE_SECONDS,
          orchestrator: c.orchestrator, archiver: c.archiver, insights: c.insights,
        },
      )
    : null;
const sweepers = new Sweepers(c.pool, c.sessions, c.finalizer, c.analysis, c.logger, { intervalMs: 30_000, graceSeconds: cfg.FINALIZE_GRACE_SECONDS, postCallEnabled: cfg.POST_CALL_ENABLED });

const consumers: InstanceType<typeof SqsConsumer>[] = [];
if (cfg.POST_CALL_ENABLED) {
  consumers.push(
    new SqsConsumer(c.aws.sqs, { name: 'analysis', queueUrl: cfg.ANALYSIS_QUEUE_URL!, concurrency: 4, visibilityTimeout: 120 }, (body) => c.analysis.handleMessage(body), c.logger),
    new SqsConsumer(c.aws.sqs, { name: 'recording', queueUrl: cfg.RECORDING_QUEUE_URL!, concurrency: 4, visibilityTimeout: 180 }, (body, ctx) => c.recording!.handleMessage(body, ctx.receiveCount), c.logger),
  );
}

scheduler?.start();
sweepers.start();
consumers.forEach((q) => q.start());
c.logger.info(
  { instance: cfg.INSTANCE_ID, orchestrator: cfg.ORCHESTRATOR, postCall: cfg.POST_CALL_ENABLED, recording: cfg.RECORDING_ENABLED, insights: cfg.CALL_INSIGHTS_ENABLED },
  'worker started',
);

const shutdown = async (signal: string) => {
  c.logger.info({ signal }, 'shutting down worker');
  sweepers.stop();
  await Promise.allSettled([scheduler?.stop(), temporal?.stop(), ...consumers.map((q) => q.stop())]);
  await c.orchestrator.close();
  await c.postCall.close();
  await c.pool.end();
  process.exit(0);
};
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
