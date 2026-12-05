import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { Worker } from "node:worker_threads";
import type { Call } from "../types.ts";
import type { InputInfo } from "./adapter.ts";
import type { AuditOutcome } from "./auditor.ts";
import type { AuditReply, AuditRequest } from "./auditWorker.ts";

/**
 * Audits calls on worker threads, so a run can use more than one core.
 * Only the audit itself moves: ingest, validation, idempotency, the bounded queue, the ledger and the output order
 * stay on the main thread, which keeps one owner for I1 and I2, and sorts outputs by input position for I3.
 * The pool plugs into runPipeline as its `audit` function; with concurrency ≥ threads, several calls are in flight.
 * - Each call goes to the thread with the fewest calls in flight.
 * - A thread that crashes is replaced (up to maxRestarts times). The calls it held are rejected, so they land in
 *   the DLQ as audit_error: nothing is lost (I1) and nothing is passed unaudited (fail closed).
 */

export interface ThreadPoolOptions {
  threads: number;
  /** The thread's script. Default: auditWorker next to this file (.ts under tsx and vitest, .js once built). */
  workerUrl?: URL;
  /** Crashed threads replaced before the pool gives up on a slot. Default 3. */
  maxRestarts?: number;
}

interface Pending {
  resolve(outcome: AuditOutcome): void;
  reject(err: Error): void;
}

interface Slot {
  worker: Worker;
  inFlight: Map<number, Pending>;
}

export const MAX_THREADS = 256;

/** Calls in flight for a run on `threads` threads: two per thread, so each has its next call waiting. In-process: 4. */
export function defaultConcurrency(threads: number): number {
  return threads > 1 ? Math.max(4, 2 * threads) : 4;
}

function defaultWorkerUrl(): URL {
  return new URL(import.meta.url.endsWith(".ts") ? "./auditWorker.ts" : "./auditWorker.js", import.meta.url);
}

/**
 * The URL a Worker should load. A built .js script loads as it is. A .ts script (under vitest or `npm run dev`)
 * needs tsx's loader inside the thread, and `--import tsx` in execArgv does not reach a thread's entry point,
 * so a one-line module registers tsx's ESM hooks first, then imports the script.
 */
export function workerEntry(script: URL): URL {
  if (!script.pathname.endsWith(".ts")) return script;
  const tsxApi = pathToFileURL(join(dirname(createRequire(import.meta.url).resolve("tsx/esm/api")), "index.mjs")).href;
  const code = `import { register } from ${JSON.stringify(tsxApi)}; register(); await import(${JSON.stringify(script.href)});`;
  return new URL(`data:text/javascript,${encodeURIComponent(code)}`);
}

export class AuditThreadPool {
  readonly threads: number;
  private readonly workerUrl: URL;
  private readonly maxRestarts: number;
  private readonly slots: Slot[] = [];
  private nextId = 0;
  private closed = false;
  /** Threads replaced after a crash. */
  restarts = 0;

  constructor(opts: ThreadPoolOptions) {
    if (!Number.isInteger(opts.threads) || opts.threads < 1 || opts.threads > MAX_THREADS) {
      throw new RangeError(`threads must be an integer from 1 to ${MAX_THREADS}, got ${opts.threads}`);
    }
    this.threads = opts.threads;
    this.workerUrl = opts.workerUrl ?? defaultWorkerUrl();
    this.maxRestarts = opts.maxRestarts ?? 3;
    for (let i = 0; i < opts.threads; i++) this.slots.push(this.spawn());
  }

  /** Threads currently running. */
  get size(): number {
    return this.slots.length;
  }

  /** Audits one call on the least busy thread. Rejects if the thread fails or the pool is closed. */
  audit(call: Call, input?: InputInfo): Promise<AuditOutcome> {
    if (this.closed) return Promise.reject(new Error("audit thread pool is closed"));
    let slot = this.slots[0];
    if (!slot) return Promise.reject(new Error("no audit threads left"));
    for (const s of this.slots) if (s.inFlight.size < slot.inFlight.size) slot = s;
    const id = this.nextId++;
    const req: AuditRequest = input ? { id, call, input } : { id, call };
    const target = slot;
    return new Promise<AuditOutcome>((resolve, reject) => {
      target.inFlight.set(id, { resolve, reject });
      target.worker.postMessage(req);
    });
  }

  /** Stops every thread. Calls still in flight are rejected. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const workers = this.slots.map((s) => s.worker);
    await Promise.all(workers.map((w) => w.terminate()));
    for (const slot of this.slots.splice(0)) this.fail(slot, new Error("audit thread pool closed"));
  }

  private spawn(): Slot {
    const worker = new Worker(workerEntry(this.workerUrl));
    const slot: Slot = { worker, inFlight: new Map() };
    worker.on("message", (reply: AuditReply) => {
      const pending = slot.inFlight.get(reply.id);
      if (!pending) return;
      slot.inFlight.delete(reply.id);
      if (reply.ok) pending.resolve(reply.outcome);
      else pending.reject(new Error(reply.error));
    });
    worker.on("error", (err) => this.lost(slot, err));
    worker.on("exit", (code) => this.lost(slot, new Error(`exited with code ${code}`)));
    return slot;
  }

  private fail(slot: Slot, err: Error): void {
    for (const pending of slot.inFlight.values()) pending.reject(err);
    slot.inFlight.clear();
  }

  /** A thread died: its calls fail (they go to the DLQ), and a new thread takes its place while restarts remain. */
  private lost(slot: Slot, cause: Error): void {
    const i = this.slots.indexOf(slot);
    if (i < 0) return; // already handled ("error" is followed by "exit")
    this.fail(slot, new Error(`audit thread failed: ${cause.message}`));
    if (!this.closed && this.restarts < this.maxRestarts) {
      this.restarts++;
      this.slots[i] = this.spawn();
    } else {
      this.slots.splice(i, 1);
    }
  }
}
