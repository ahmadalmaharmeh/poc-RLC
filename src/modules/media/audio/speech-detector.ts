/**
 * Minimal energy-based voice activity detector for the inbound phone leg.
 * Used only to know "the customer is talking right now" (transcripts arrive after they stop),
 * so it errs towards reporting speech: a false positive merely postpones a silence check-in.
 */
export class SpeechDetector {
  private loudFrames = 0;

  constructor(
    /** RMS (PCM16) above which a frame counts as voiced. Phone speech is typically 1000-6000, line noise < 300. */
    private readonly rmsThreshold = 900,
    /** Consecutive voiced frames (~20 ms each) needed to report speech. */
    private readonly minFrames = 3,
  ) {}

  /** Feed one frame of PCM16LE audio; returns true while the customer is speaking. */
  push(pcm: Buffer): boolean {
    const n = Math.floor(pcm.length / 2);
    if (n === 0) return false;
    let sum = 0;
    for (let i = 0; i < n; i++) {
      const v = pcm.readInt16LE(i * 2);
      sum += v * v;
    }
    const rms = Math.sqrt(sum / n);
    this.loudFrames = rms >= this.rmsThreshold ? this.loudFrames + 1 : 0;
    return this.loudFrames >= this.minFrames;
  }
}
