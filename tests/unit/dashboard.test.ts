import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { LabelledSet, Truth } from "../../src/metrics/confusion.ts";
import { startDashboard, type Dashboard } from "../../src/dashboard/server.ts";
import { generateCalls } from "../../src/generator/generate.ts";
import { fixtureLines, source } from "../support/data.ts";

/** The dashboard server: page, live events, transcript lookups. Runs on a free port with no pacing. */

let dash: Dashboard;
const generated = [...generateCalls({ n: 40, seed: 9, family: "B" })];

beforeAll(async () => {
  const truths = new Map<string, Truth>(generated.map((g) => [g.label.callId, g.label]));
  const sets: LabelledSet[] = [{ name: "family B (held-out)", truths }];
  dash = await startDashboard({
    sources: [source("generated", generated.map((g) => JSON.stringify(g.call))), source("malformed", fixtureLines("malformed.jsonl"))],
    sets,
    port: 0,
    host: "127.0.0.1",
    paceMs: 0,
    concurrency: 3,
  });
  await dash.done;
});
afterAll(async () => dash?.close());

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

describe("dashboard", () => {
  it("serves one self-contained page", async () => {
    const res = await fetch(dash.url);
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('new EventSource("/events")');
    expect(html).not.toMatch(/<script[^>]+src=|<link[^>]+href=/);
    expect(html).not.toContain("innerHTML");
  });

  it("sends a snapshot with counters, the feed and the final report", async () => {
    const [snap] = await readEvents(1);
    expect(snap!.event).toBe("snapshot");
    const s = snap!.data as {
      policies: { id: string }[];
      counters: { audited: number; PASS: number; FAIL: number; NEEDS_REVIEW: number };
      feed: { callId: string }[];
      final: { conservation: { ok: boolean }; evaluation: { name: string; calls: number }[] };
    };
    expect(s.policies).toHaveLength(8);
    expect(s.counters.audited).toBe(s.counters.PASS + s.counters.FAIL + s.counters.NEEDS_REVIEW);
    expect(s.feed.length).toBe(s.counters.audited);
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
