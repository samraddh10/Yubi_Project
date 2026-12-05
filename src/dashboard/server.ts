import { existsSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { extname, join, normalize, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { evaluateSet, type LabelledSet } from "../metrics/confusion.ts";
import { buildReport, type RunReport } from "../metrics/report.ts";
import { auditCall, runPipeline } from "../pipeline/auditor.ts";
import type { Source } from "../pipeline/ingest.ts";
import type { Intervention } from "../pipeline/stream.ts";
import { CATALOG } from "../policies/catalog.ts";
import { POLICY_IDS, type Call, type PolicyId, type Verdict } from "../types.ts";

/**
 * The live dashboard server: node:http and server-sent events, serving the React app that Vite builds into
 * dist/web (src/dashboard/web). The server audits its input once, at full speed unless paceMs slows it to be watched,
 * and streams each verdict as it is made. The page fetches a call's transcript and findings on demand.
 * Tier 2 stays off here: the dashboard is a view of the audit, not a way to spend quota.
 *
 * API: GET /events (SSE: snapshot, verdict, done), GET /api/call?id=..., and the static UI at /.
 */

export interface DashboardOptions {
  sources: Source[];
  sets: LabelledSet[];
  port: number;
  host: string;
  /** Milliseconds each worker waits after a call, so the feed moves at a watchable speed. */
  paceMs: number;
  concurrency: number;
  /** The built UI. Default: dist/web next to the compiled server, or the repo's dist/web when run from src/ by tsx. */
  webRoot?: string;
}

/** Where `npm run build` puts the UI, seen from dist/dashboard/server.js or from src/dashboard/server.ts. */
export function defaultWebRoot(): string {
  const candidates = [new URL("../web/", import.meta.url), new URL("../../dist/web/", import.meta.url)].map((u) => fileURLToPath(u));
  return candidates.find((dir) => existsSync(join(dir, "index.html"))) ?? candidates[0]!;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json",
  ".ico": "image/x-icon",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const NOT_BUILT = `<!doctype html><meta charset="utf-8"><title>Dashboard not built</title>
<body style="font:15px system-ui;background:#0b0f16;color:#e6edf3;padding:40px">
<h1 style="font-size:18px">The dashboard UI has not been built</h1>
<p>Run <code>npm run build</code> (or use <code>make dashboard</code>, which builds it in Docker). The live API is up at <code>/events</code>.</p>`;

/**
 * Serves a file from the built UI. Only paths that stay inside `root` are served (no ../ escapes);
 * hashed assets are cached for good, index.html never.
 */
function serveStatic(root: string, pathname: string, res: ServerResponse): boolean {
  let rel: string;
  try {
    rel = decodeURIComponent(pathname === "/" ? "/index.html" : pathname);
  } catch {
    return false;
  }
  const base = normalize(root.endsWith(sep) ? root : root + sep);
  const file = normalize(join(base, rel));
  if (!file.startsWith(base) || !existsSync(file) || !statSync(file).isFile()) return false;
  const type = CONTENT_TYPES[extname(file).toLowerCase()] ?? "application/octet-stream";
  const cache = rel.startsWith("/assets/") ? "public, max-age=31536000, immutable" : "no-store";
  res.writeHead(200, { "content-type": type, "cache-control": cache, "x-content-type-options": "nosniff" }).end(readFileSync(file));
  return true;
}

interface FeedItem {
  seq: number;
  /** Milliseconds since the audit started, when the verdict was made. */
  t: number;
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
  /** Verdicts in each second of the run, kept whole (the feed keeps only the latest), so a page opened late still draws the full throughput curve. */
  const perSecond: number[] = [];
  const clients = new Set<ServerResponse>();
  let final: RunReport | null = null;
  let seq = 0;
  const webRoot = opts.webRoot ?? defaultWebRoot();
  const startedAt = Date.now();
  let t0 = 0;
  const run = { startedAt, sources: opts.sources.map((s) => s.name), concurrency: opts.concurrency, paceMs: opts.paceMs };

  const send = (res: ServerResponse, event: string, data: unknown) => res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  const broadcast = (event: string, data: unknown) => {
    for (const res of clients) send(res, event, data);
  };
  const policies = CATALOG.map((p) => ({ id: p.id, title: p.title, rule: p.rule, tier: p.tier, semanticBackup: p.semanticBackup === true, intervene: p.intervene }));

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    if (url.pathname === "/events") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      clients.add(res);
      req.on("close", () => clients.delete(res));
      send(res, "snapshot", { run, policies, counters, feed, perSecond, final });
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
    if (serveStatic(webRoot, url.pathname, res)) return;
    if (url.pathname === "/") {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" }).end(NOT_BUILT);
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolve) => server.listen(opts.port, opts.host, resolve));
  const address = server.address() as AddressInfo;
  const url = `http://${opts.host.includes(":") ? `[${opts.host}]` : opts.host}:${address.port}/`;

  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const done = (async () => {
    t0 = performance.now();
    const result = await runPipeline(opts.sources, {
      concurrency: opts.concurrency,
      audit: async (call, input) => {
        const out = auditCall(call, { input });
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
        const item: FeedItem = { seq: ++seq, t: Math.round(performance.now() - t0), callId: call.callId, campaign: call.campaign, verdict: v.verdict, fail, review, interventions: out.interventions.length };
        feed.push(item);
        if (feed.length > FEED_KEEP) feed.shift();
        const second = Math.floor(item.t / 1000);
        while (perSecond.length <= second) perSecond.push(0);
        perSecond[second]!++;
        broadcast("verdict", { item, counters });
        // A pause, or at full speed a turn of the event loop (no timer, so no 15.6 ms step on Windows): the audit is
        // synchronous, and without this the server could not answer the page or stream verdicts until it ended.
        if (opts.paceMs > 0) await sleep(opts.paceMs);
        else await new Promise<void>((resolve) => setImmediate(resolve));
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
