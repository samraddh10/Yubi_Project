import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LabelledSet, Truth } from "../../src/metrics/confusion.ts";
import { startDashboard, type Dashboard } from "../../src/dashboard/server.ts";
import { generateCalls } from "../../src/generator/generate.ts";
import { fixtureLines, source } from "../support/data.ts";

/**
 * The dashboard server: the built UI as static files, live events, and transcript lookups.
 * It runs on a free port with no pacing, serving a stand-in UI from a temp folder (the real one is built by Vite).
 */

let dash: Dashboard;
let web: string;
const generated = [...generateCalls({ n: 40, seed: 9, family: "B" })];

beforeAll(async () => {
  web = mkdtempSync(join(tmpdir(), "vaa-web-"));
  mkdirSync(join(web, "assets"));
  writeFileSync(join(web, "index.html"), '<!doctype html><div id="root"></div><script type="module" src="./assets/app.js"></script>');
  writeFileSync(join(web, "assets", "app.js"), "console.log('ui');");
  writeFileSync(join(tmpdir(), "vaa-secret.txt"), "outside the web root");

  const truths = new Map<string, Truth>(generated.map((g) => [g.label.callId, g.label]));
  const sets: LabelledSet[] = [{ name: "family B (held-out)", truths }];
  dash = await startDashboard({
    sources: [source("generated", generated.map((g) => JSON.stringify(g.call))), source("malformed", fixtureLines("malformed.jsonl"))],
    sets,
    port: 0,
    host: "127.0.0.1",
    paceMs: 0,
    concurrency: 3,
    webRoot: web,
  });
  await dash.done;
});
afterAll(async () => {
  await dash?.close();
  rmSync(web, { recursive: true, force: true });
  rmSync(join(tmpdir(), "vaa-secret.txt"), { force: true });
});

/** A raw GET, so the path reaches the server exactly as written (fetch would resolve "../" first). */
function rawGet(path: string): Promise<{ status: number; body: string }> {
  const { port } = new URL(dash.url);
  return new Promise((resolve, reject) => {
    request({ host: "127.0.0.1", port: Number(port), path, method: "GET" }, (res) => {
      let body = "";
      res.on("data", (chunk: Buffer) => (body += chunk.toString()));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    })
      .on("error", reject)
      .end();
  });
}

/** Reads server-sent events until `count` have arrived, then hangs up. */
async function readEvents(count: number): Promise<Array<{ event: string; data: unknown }>> {
  const res = await fetch(new URL("events", dash.url));
  expect(res.headers.get("content-type")).toBe("text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  const events: Array<{ event: string; data: unknown }> = [];
  while (events.length < count) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let end: number;
    while ((end = buffer.indexOf("\n\n")) >= 0) {
      const block = buffer.slice(0, end);
      buffer = buffer.slice(end + 2);
      const event = /^event: (.*)$/m.exec(block)?.[1] ?? "";
      const data = /^data: (.*)$/m.exec(block)?.[1] ?? "null";
      events.push({ event, data: JSON.parse(data) as unknown });
    }
  }
  await reader.cancel();
  return events;
}

describe("dashboard static files", () => {
  it("serves the built UI, caching hashed assets but never index.html", async () => {
    const page = await fetch(dash.url);
    expect(page.status).toBe(200);
    expect(page.headers.get("content-type")).toContain("text/html");
    expect(page.headers.get("cache-control")).toBe("no-store");
    expect(await page.text()).toContain('<div id="root">');
    const asset = await fetch(new URL("assets/app.js", dash.url));
    expect(asset.headers.get("content-type")).toContain("text/javascript");
    expect(asset.headers.get("cache-control")).toContain("immutable");
  });

  it.each(["/../vaa-secret.txt", "/%2e%2e/vaa-secret.txt", "/assets/..%2f..%2fvaa-secret.txt", "/..%5cvaa-secret.txt", "/%E0%A4%A"])("refuses %s", async (path) => {
    const res = await rawGet(path);
    expect(res.status).toBe(404);
    expect(res.body).not.toContain("outside the web root");
  });

  it("explains how to build the UI when it is missing", async () => {
    const empty = mkdtempSync(join(tmpdir(), "vaa-noweb-"));
    const bare = await startDashboard({ sources: [], sets: [], port: 0, host: "127.0.0.1", paceMs: 0, concurrency: 1, webRoot: empty });
    try {
      await bare.done;
      const res = await fetch(bare.url);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain("npm run build");
    } finally {
      await bare.close();
      rmSync(empty, { recursive: true, force: true });
    }
  });
});

describe("dashboard API", () => {
  it("sends a snapshot with the run, policies, counters, the feed and the final report", async () => {
    const [snap] = await readEvents(1);
    expect(snap!.event).toBe("snapshot");
    const s = snap!.data as {
      run: { sources: string[]; concurrency: number; startedAt: number };
      policies: { id: string; tier: number; semanticBackup: boolean; intervene: boolean }[];
      counters: { audited: number; PASS: number; FAIL: number; NEEDS_REVIEW: number };
      feed: { callId: string; t: number }[];
      perSecond: number[];
      final: { conservation: { ok: boolean }; evaluation: { name: string; calls: number }[] };
    };
    // The per-second counts cover the whole run, not just the feed, so a page opened late draws the full curve.
    expect(s.perSecond.reduce((a, b) => a + b, 0)).toBe(s.counters.audited);
    expect(s.run).toMatchObject({ sources: ["generated", "malformed"], concurrency: 3 });
    expect(s.policies.map((p) => p.tier)).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(s.policies.filter((p) => p.semanticBackup).map((p) => p.id)).toEqual(["P7", "P8"]);
    expect(s.counters.audited).toBe(s.counters.PASS + s.counters.FAIL + s.counters.NEEDS_REVIEW);
    expect(s.feed.length).toBe(s.counters.audited);
    expect(s.feed.every((f) => Number.isInteger(f.t) && f.t >= 0)).toBe(true);
    expect(s.final.conservation.ok).toBe(true);
    expect(s.final.evaluation).toEqual([expect.objectContaining({ name: "family B (held-out)", calls: 40 })]);
  });

  it("returns a call's transcript and verdict, and 404s unknown ones", async () => {
    const id = generated[0]!.call.callId;
    const res = await fetch(new URL(`api/call?id=${encodeURIComponent(id)}`, dash.url));
    const body = (await res.json()) as { call: { callId: string }; verdict: { callId: string } };
    expect(body.call.callId).toBe(id);
    expect(body.verdict.callId).toBe(id);
    expect((await fetch(new URL("api/call?id=nope", dash.url))).status).toBe(404);
    expect((await fetch(new URL("nope", dash.url))).status).toBe(404);
    expect((await fetch(dash.url, { method: "POST" })).status).toBe(405);
  });
});
