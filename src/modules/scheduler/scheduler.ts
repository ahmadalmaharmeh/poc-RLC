import type { Pool } from '../../db/pool.js';
import type { Logger } from '../../shared/logger.js';
import type { CallDispatcher } from './call-dispatcher.js';
import type { QueueRepository } from './queue.repository.js';

/** Polls for due queue items and dispatches calls. Safe to run on many workers (SKIP LOCKED leases). */
export class CallScheduler {
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly pool: Pool,
    private readonly queue: QueueRepository,
    private readonly dispatcher: CallDispatcher,
    private readonly logger: Logger,
    private readonly opts: { instanceId: string; intervalMs: number; batchSize: number; leaseSeconds: number },
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.tick(), this.opts.intervalMs);
    void this.tick();
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    while (this.running) await new Promise((r) => setTimeout(r, 50));
  }

  async tick(): Promise<number> {
    if (this.running) return 0; // never overlap ticks
    this.running = true;
    try {
      const reclaimed = await this.queue.reclaimExpiredLeases(this.pool);
      if (reclaimed) this.logger.warn({ reclaimed }, 'reclaimed expired queue leases');
      const items = await this.queue.claimDue(this.pool, this.opts.instanceId, this.opts.batchSize, this.opts.leaseSeconds);
      const results = await Promise.allSettled(items.map((i) => this.dispatcher.dispatch(i)));
      results.forEach((r, idx) => {
        if (r.status === 'rejected') this.logger.error({ err: r.reason, queueItemId: items[idx]!.id }, 'dispatch failed');
      });
      return items.length;
    } catch (err) {
      this.logger.error({ err }, 'scheduler tick failed');
      return 0;
    } finally {
      this.running = false;
    }
  }
}
