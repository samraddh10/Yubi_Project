import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { evaluateSet, type LabelledSet } from "../metrics/confusion.ts";
import { buildReport, type RunReport } from "../metrics/report.ts";
import { auditCall, runPipeline } from "../pipeline/auditor.ts";
import type { Source } from "../pipeline/ingest.ts";
import type { Intervention } from "../pipeline/stream.ts";
import { CATALOG } from "../policies/catalog.ts";
import { POLICY_IDS, type Call, type PolicyId, type Verdict } from "../types.ts";
import { PAGE } from "./page.ts";

/**
 * The live dashboard: node:http, server-sent events, and one page with no build step.
 * The server audits its input once, at a set pace so the feed can be watched, and streams each verdict
 * as it is made. Clicking a call fetches its transcript with the evidence marked.
 * Tier 2 stays off here: the dashboard is a view of the audit, not a way to spend quota.
 */

export interface DashboardOptions {
  sources: Source[];
  sets: LabelledSet[];
  port: number;
  host: string;
  /** Milliseconds each worker waits after a call, so the feed moves at a watchable speed. */
  paceMs: number;
  concurrency: number;
}

interface FeedItem {
  seq: number;
  callId: string;
  campaign: Call["campaign"];
  verdict: Verdict["verdict"];
  fail: PolicyId[];
  review: PolicyId[];
  interventions: number;
}

interface Counters {
  audited: number;
  PASS: number;
  FAIL: number;
  NEEDS_REVIEW: number;
  interventions: number;
  failByPolicy: Record<PolicyId, number>;
  reviewByPolicy: Record<PolicyId, number>;
  interventionsByPolicy: Record<PolicyId, number>;
}

export interface Dashboard {
  url: string;
  server: Server;
  /** Resolves with the run report when the audit finishes. */
  done: Promise<RunReport>;
  close(): Promise<void>;
}

const FEED_KEEP = 200;
const zero = () => Object.fromEntries(POLICY_IDS.map((p) => [p, 0])) as Record<PolicyId, number>;

export async function startDashboard(opts: DashboardOptions): Promise<Dashboard> {
  const calls = new Map<string, { call: Call; verdict: Verdict; interventions: Intervention[] }>();
  const counters: Counters = { audited: 0, PASS: 0, FAIL: 0, NEEDS_REVIEW: 0, interventions: 0, failByPolicy: zero(), reviewByPolicy: zero(), interventionsByPolicy: zero() };
  const feed: FeedItem[] = [];
  const clients = new Set<ServerResponse>();
  let final: RunReport | null = null;
  let seq = 0;

  const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event: string, data: unknown) => {
    for (const res of clients) send(res, event, data);
  };
  const policies = CATALOG.map((p) => ({ id: p.id, title: p.title, rule: p.rule }));

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(PAGE);
      return;
    }
    if (url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      clients.add(res);
      req.on("close", () => clients.delete(res));
      send(res, "snapshot", { policies, counters, feed, final });
      return;
    }
    if (url.pathname === "/api/call") {
      const entry = calls.get(url.searchParams.get("id") ?? "");
      if (!entry) {
        res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown call" }));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(entry));
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const address = server.address() as AddressInfo;
  const url = `http://${opts.host.includes(":") ? `[${opts.host}]` : opts.host}:${address.port}/`;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const done = (async () => {
    const result = await runPipeline(opts.sources, {
      concurrency: opts.concurrency,
      audit: async (call) => {
        const out = auditCall(call);
        const v = out.verdict;
        calls.set(call.callId, { call, verdict: v, interventions: out.interventions });
        counters.audited++;
        counters[v.verdict]++;
        const fail = [...new Set(v.findings.filter((f) => f.severity === "high").map((f) => f.policyId))].sort();
        const review = [...new Set(v.findings.filter((f) => f.severity !== "high").map((f) => f.policyId))].filter((p) => !fail.includes(p)).sort();
        for (const p of fail) counters.failByPolicy[p]++;
        for (const p of review) counters.reviewByPolicy[p]++;
        for (const i of out.interventions) {
          counters.interventions++;
          counters.interventionsByPolicy[i.policyId]++;
        }
        const item: FeedItem = { seq: ++seq, callId: call.callId, campaign: call.campaign, verdict: v.verdict, fail, review, interventions: out.interventions.length };
        feed.push(item);
        if (feed.length > FEED_KEEP) feed.shift();
        broadcast("verdict", { item, counters });
        if (opts.paceMs > 0) await sleep(opts.paceMs);
        return out;
      },
    });
    const evaluation = opts.sets.map((set) => evaluateSet(set, result.verdicts));
    final = buildReport(result, { sources: opts.sources.map((s) => s.name), concurrency: opts.concurrency, evaluation });
    broadcast("done", { final });
    return final;
  })();

  return {
    url,
    server,
    done,
    close: async () => {
      for (const res of clients) res.end();
      clients.clear();
      await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    },
  };
}
