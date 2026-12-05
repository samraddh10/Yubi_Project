import { describe, expect, it } from "vitest";
import { auditCall, runPipeline } from "../../src/pipeline/auditor.ts";
import { handle } from "../../src/pipeline/auditWorker.ts";
import { AuditThreadPool, MAX_THREADS, defaultConcurrency, workerEntry } from "../../src/pipeline/threadPool.ts";
import { generated } from "../support/data.ts";

const crashWorker = new URL("../support/crashWorker.ts", import.meta.url);

describe("AuditThreadPool", () => {
  it("gives the same outcomes as the in-process audit", async () => {
    const calls = generated(60, 21);
    const pool = new AuditThreadPool({ threads: 3 });
    try {
      expect(pool.size).toBe(3);
      const outs = await Promise.all(calls.map((c) => pool.audit(c)));
      outs.forEach((out, i) => {
        const local = auditCall(calls[i]!);
        expect(out.verdict).toEqual(local.verdict);
        expect(out.interventions).toEqual(local.interventions);
        expect(out.escalations).toEqual(local.escalations);
        expect(out.turnMicros).toHaveLength(calls[i]!.turns.length);
      });
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("rejects a call the auditor fails on, and replaces a thread that crashes", async () => {
    const [call] = generated(1, 3);
    const pool = new AuditThreadPool({ threads: 1, workerUrl: crashWorker });
    try {
      await expect(pool.audit({ ...call!, callId: "boom-1" })).rejects.toThrow("boom");
      await expect(pool.audit({ ...call!, callId: "crash-1" })).rejects.toThrow(/audit thread failed: exited with code 3/);
      expect(pool.restarts).toBe(1);
      expect(pool.size).toBe(1);
      expect((await pool.audit(call!)).verdict).toEqual(auditCall(call!).verdict);
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("gives a slot up after its restarts, and then refuses calls", async () => {
    const [call] = generated(1, 3);
    const pool = new AuditThreadPool({ threads: 1, workerUrl: crashWorker, maxRestarts: 0 });
    try {
      await expect(pool.audit({ ...call!, callId: "crash-2" })).rejects.toThrow(/audit thread failed/);
      expect(pool.size).toBe(0);
      await expect(pool.audit(call!)).rejects.toThrow(/no audit threads left/);
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("sends calls lost with a crashed thread to the DLQ, never to PASS, so I1 still holds", async () => {
    const calls = generated(30, 4);
    const lines = calls.map((c, i) => JSON.stringify(i === 10 ? { ...c, callId: "crash-3" } : c));
    const pool = new AuditThreadPool({ threads: 2, workerUrl: crashWorker });
    try {
      const r = await runPipeline([{ name: "crashy", lines }], { concurrency: 4, audit: (call, input) => pool.audit(call, input) });
      expect(r.conservation.ok).toBe(true);
      expect(r.verdicts.length + r.dlq.length).toBe(30);
      expect(r.dlq.every((d) => d.reason === "audit_error")).toBe(true);
      expect(r.dlq.map((d) => d.callId)).toContain("crash-3");
      expect(r.verdicts.map((v) => v.callId)).not.toContain("crash-3");
    } finally {
      await pool.close();
    }
  }, 60_000);

  it("refuses calls once closed, and closes twice safely", async () => {
    const [call] = generated(1, 5);
    const pool = new AuditThreadPool({ threads: 1 });
    await pool.close();
    await pool.close();
    await expect(pool.audit(call!)).rejects.toThrow(/closed/);
  }, 60_000);

  it("checks its thread count", () => {
    for (const threads of [0, 1.5, MAX_THREADS + 1]) expect(() => new AuditThreadPool({ threads })).toThrow(RangeError);
  });
});

describe("defaultConcurrency", () => {
  it("keeps 4 in-process and two calls per thread on threads", () => {
    expect(defaultConcurrency(1)).toBe(4);
    expect(defaultConcurrency(2)).toBe(4);
    expect(defaultConcurrency(8)).toBe(16);
  });
});

describe("workerEntry", () => {
  it("loads a built .js thread as it is, and a .ts thread through tsx's loader", () => {
    const js = new URL("file:///app/dist/pipeline/auditWorker.js");
    expect(workerEntry(js)).toBe(js);
    const ts = workerEntry(new URL("file:///repo/src/pipeline/auditWorker.ts"));
    expect(ts.protocol).toBe("data:");
    const code = decodeURIComponent(ts.href.slice("data:text/javascript,".length));
    expect(code).toMatch(/^import \{ register \} from "file:\/\/\/.*tsx\/dist\/esm\/api\/index\.mjs"; register\(\); await import\("file:\/\/\/repo\/src\/pipeline\/auditWorker\.ts"\);$/);
  });
});

describe("auditWorker handle", () => {
  it("turns an auditor error into an error reply instead of crashing the thread", () => {
    const [call] = generated(1, 6);
    const broken = { ...call!, turns: call!.turns.map((t, i) => (i === 1 ? { ...t, i: 5 } : t)) };
    const reply = handle({ id: 7, call: broken });
    expect(reply).toMatchObject({ id: 7, ok: false });
    expect(handle({ id: 8, call: call! })).toMatchObject({ id: 8, ok: true });
  });
});
