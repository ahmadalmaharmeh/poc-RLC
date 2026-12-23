/**
 * Minimal async-iterable queue used to feed Bedrock's bidirectional request stream.
 * `maxSize` bounds memory for real-time audio: when full, the oldest droppable item is evicted.
 */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | null = null;
  private closed = false;
  dropped = 0;

  constructor(
    private readonly maxSize = Infinity,
    private readonly droppable: (item: T) => boolean = () => false,
  ) {}

  push(item: T): void {
    if (this.closed) return;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: item, done: false });
      return;
    }
    if (this.items.length >= this.maxSize) {
      const idx = this.items.findIndex(this.droppable);
      if (idx >= 0) {
        this.items.splice(idx, 1);
        this.dropped++;
      }
    }
    this.items.push(item);
  }

  close(): void {
    this.closed = true;
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w({ value: undefined, done: true });
    }
  }

  get size(): number {
    return this.items.length;
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
      return: () => {
        this.close();
        return Promise.resolve({ value: undefined, done: true });
      },
    };
  }
}
