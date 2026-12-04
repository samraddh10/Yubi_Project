/**
 * The work queue between ingest and the auditor workers. InMemoryQueue is the single-process version;
 * a Redis Streams adapter can sit behind the same interface when ingest and workers run on separate machines.
 */
export interface Queue<T> {
  /** Resolves once the item is accepted. Waits while the queue is full (backpressure). Rejects after close(). */
  push(item: T): Promise<void>;
  /** The oldest item. Waits while the queue is empty, and resolves undefined once it is closed and drained. */
  pop(): Promise<T | undefined>;
  /** No more pushes. Items already queued are still delivered. */
  close(): void;
  /** Items waiting to be popped. */
  readonly size: number;
}
