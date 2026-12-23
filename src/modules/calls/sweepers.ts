import type { Pool } from '../../db/pool.js';
import type { Logger } from '../../shared/logger.js';
import type { AnalysisService } from '../analysis/analysis.service.js';
import type { CallFinalizer } from './call-finalizer.js';
import type { CallSessionRepository } from './call-session.repository.js';

/**
 * Periodic self-healing for everything that can be lost between systems:
 *  1. terminal calls whose media stream never closed cleanly -> finalize after grace
 *  2. calls that never received a terminal callback            -> fail so the lead is retried
 *  3. analysis jobs committed but never published / lost        -> republish (outbox)
 */
export class Sweepers {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly pool: Pool,
    private readonly sessions: CallSessionRepository,
    private readonly finalizer: CallFinalizer,
    private readonly analysis: AnalysisService,
    private readonly logger: Logger,
    private readonly opts: { intervalMs: number; graceSeconds: number; postCallEnabled: boolean },
  ) {}

  start(): void {
    this.timer = setInterval(() => void this.run(), this.opts.intervalMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  async run(): Promise<void> {
    try {
      for (const id of await this.sessions.findStuckForFinalization(this.pool, this.opts.graceSeconds)) {
        await this.finalizer.tryFinalize(id);
      }
      const abandoned = await this.sessions.failAbandoned(this.pool, 120);
      for (const id of abandoned) {
        this.logger.warn({ callSessionId: id }, 'abandoned call failed by sweeper');
        await this.finalizer.tryFinalize(id);
      }
      if (!this.opts.postCallEnabled) return;
      const republished = await this.analysis.republishStale((id, v) => this.finalizer.publishAnalysis(id, v));
      if (republished) this.logger.info({ republished }, 'republished stale analysis jobs');
    } catch (err) {
      this.logger.error({ err }, 'sweeper run failed');
    }
  }
}
