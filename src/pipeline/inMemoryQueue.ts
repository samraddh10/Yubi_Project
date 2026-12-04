import type { Queue } from "./queue.ts";

/**
 * A bounded FIFO queue for one process. push() waits while `capacity` items are queued, so a fast reader
 * cannot run ahead of slow workers and fill memory. An item goes straight to a waiting pop() when there is one.
 */
export class InMemoryQueue<T> implements Queue<T> {
  private readonly items: T[] = [];
  private readonly takers: Array<(item: T | undefined) => void> = [];
  private readonly pushers: Array<() => void> = [];
  private closed = false;
  /** The most items that were ever queued at once. Never above capacity. */
  highWater = 0;

  constructor(readonly capacity: number) {
    if (!Number.isInteger(capacity) || capacity < 1) throw new RangeError(`queue capacity must be a positive integer, got ${capacity}`);
  }

  get size(): number {
    return this.items.length;
  }

  async push(item: T): Promise<void> {
    for (;;) {
      if (this.closed) throw new Error("InMemoryQueue: push() after close()");
      // Check for a waiting reader on every pass: one may have arrived while this push was waiting for room.
      const taker = this.takers.shift();
      if (taker) {
        taker(item);
        return;
      }
      if (this.items.length < this.capacity) {
        this.items.push(item);
        if (this.items.length > this.highWater) this.highWater = this.items.length;
        return;
      }
      await new Promise<void>((resolve) => this.pushers.push(resolve));
    }
  }

  async pop(): Promise<T | undefined> {
    if (this.items.length > 0) {
      const item = this.items.shift() as T;
      this.pushers.shift()?.();
      return item;
    }
    if (this.closed) return undefined;
    return new Promise<T | undefined>((resolve) => this.takers.push(resolve));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const taker of this.takers.splice(0)) taker(undefined);
    for (const pusher of this.pushers.splice(0)) pusher();
  }
}
