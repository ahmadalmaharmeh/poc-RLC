/**
 * Streaming mono PCM16 resampler. Keeps state between calls so chunk boundaries are seamless.
 *  - downsampling: box-filter average over the source window (cheap anti-aliasing, fine for 8 kHz telephony)
 *  - upsampling: linear interpolation
 */
export class Resampler {
  private readonly step: number;
  private buf: Float64Array = new Float64Array(0);
  private pos = 0;

  constructor(
    readonly inRate: number,
    readonly outRate: number,
  ) {
    if (inRate <= 0 || outRate <= 0) throw new RangeError('sample rates must be positive');
    this.step = inRate / outRate;
  }

  process(input: Int16Array): Int16Array {
    if (this.inRate === this.outRate) return input;

    const merged = new Float64Array(this.buf.length + input.length);
    merged.set(this.buf);
    for (let i = 0; i < input.length; i++) merged[this.buf.length + i] = input[i]!;

    const out: number[] = [];
    const len = merged.length;
    let pos = this.pos;

    if (this.step >= 1) {
      for (;;) {
        const lo = Math.floor(pos);
        const hi = Math.max(lo + 1, Math.floor(pos + this.step));
        if (hi > len) break;
        let sum = 0;
        for (let i = lo; i < hi; i++) sum += merged[i]!;
        out.push(sum / (hi - lo));
        pos += this.step;
      }
    } else {
      for (;;) {
        const lo = Math.floor(pos);
        if (lo + 1 >= len) break;
        const frac = pos - lo;
        out.push(merged[lo]! * (1 - frac) + merged[lo + 1]! * frac);
        pos += this.step;
      }
    }

    const consumed = Math.min(Math.floor(pos), len);
    this.buf = merged.slice(consumed);
    this.pos = pos - consumed;

    const result = new Int16Array(out.length);
    for (let i = 0; i < out.length; i++) result[i] = Math.max(-32768, Math.min(32767, Math.round(out[i]!)));
    return result;
  }
}
