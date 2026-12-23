import type { Pool } from '../../db/pool.js';
import type { Speaker } from '../../domain/types.js';
import type { Logger } from '../../shared/logger.js';
import type { TranscriptRepository } from './transcript.repository.js';

/**
 * Persists FINAL transcript turns in order without ever blocking the audio path.
 * Writes are chained on one promise so DB latency can't reorder or stall the call;
 * any failed write marks the transcript `incomplete` instead of silently pretending it is whole.
 */
export class TranscriptCollector {
  private seq = 0;
  private chain: Promise<void> = Promise.resolve();
  private failed = false;
  private last: { sequence: number; speaker: Speaker; text: string; stage: string } | null = null;

  constructor(
    private readonly callSessionId: string,
    private readonly repo: TranscriptRepository,
    private readonly pool: Pool,
    private readonly logger: Logger,
  ) {}

  add(speaker: Speaker, text: string, stage = 'FINAL', at = new Date()): void {
    const trimmed = text.trim();
    if (!trimmed) return;

    // Nova may deliver a FINAL copy of an assistant turn we already stored from its SPECULATIVE text.
    // Merge instead of duplicating: same speaker, nothing in between, and the texts overlap.
    const prev = this.last;
    if (prev && prev.speaker === speaker && stage === 'FINAL' && prev.stage !== 'FINAL' && overlaps(prev.text, trimmed)) {
      const sequence = prev.sequence;
      this.last = { sequence, speaker, text: trimmed, stage };
      this.chain = this.chain.then(() => this.guard(sequence, () => this.repo.update(this.pool, this.callSessionId, sequence, { text: trimmed, stage })));
      return;
    }

    const sequence = ++this.seq;
    this.last = { sequence, speaker, text: trimmed, stage };
    this.chain = this.chain.then(() =>
      this.guard(sequence, () => this.repo.insert(this.pool, this.callSessionId, { sequence, speaker, text: trimmed, occurredAt: at, stage })),
    );
  }

  private async guard(sequence: number, write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (err) {
      this.failed = true;
      this.logger.error({ err, sequence }, 'transcript write failed');
    }
  }

  /** Wait for pending writes; returns the completeness verdict. */
  async flush(): Promise<'complete' | 'incomplete'> {
    await this.chain;
    return this.failed ? 'incomplete' : 'complete';
  }
}

const norm = (t: string) => t.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
/** One text contains the other (a FINAL copy may be truncated if the customer interrupted). */
function overlaps(a: string, b: string): boolean {
  const x = norm(a);
  const y = norm(b);
  return x === y || x.startsWith(y) || y.startsWith(x);
}
