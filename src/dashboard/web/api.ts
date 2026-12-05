import { useEffect, useReducer, useRef } from "react";
import type { Call, Finding, PolicyId, Verdict } from "../../types.ts";

/**
 * The dashboard's view of the server API (src/dashboard/server.ts): server-sent events on /events and
 * /api/call for one call. Report types are declared here, shaped as the JSON arrives (NaN becomes null),
 * so the browser bundle never pulls in server modules.
 */

export type VerdictKind = Verdict["verdict"];
export type { Call, Finding, PolicyId, Verdict };

export interface PolicyInfo {
  id: PolicyId;
  title: string;
  rule: string;
  tier: 0 | 1;
  /** A rule (tier 0) that the semantic tiers also check. */
  semanticBackup: boolean;
  intervene: boolean;
}

export interface Counters {
  audited: number;
  PASS: number;
  FAIL: number;
  NEEDS_REVIEW: number;
  interventions: number;
  failByPolicy: Record<PolicyId, number>;
  reviewByPolicy: Record<PolicyId, number>;
  interventionsByPolicy: Record<PolicyId, number>;
}

export interface FeedItem {
  seq: number;
  /** Milliseconds since the audit started. */
  t: number;
  callId: string;
  campaign: Call["campaign"];
  verdict: VerdictKind;
  fail: PolicyId[];
  review: PolicyId[];
  interventions: number;
}

export interface RunInfo {
  startedAt: number;
  sources: string[];
  concurrency: number;
  paceMs: number;
}

/** A proportion with its 95% Wilson interval; null where the server had NaN (no trials). */
export interface Rate {
  k: number;
  n: number;
  value: number | null;
  ci: { lo: number | null; hi: number | null };
}

type VerdictCounts = Record<VerdictKind, number>;

export interface PolicyEval {
  policyId: PolicyId;
  positives: number;
  tp: number;
  fp: number;
  fn: number;
  precision: Rate;
  recall: Rate;
  f1: number | null;
  flaggedRecall: Rate;
  evidenceTurn: Rate;
  nearMiss: { calls: number; fail: number; review: number };
}

export interface SetEval {
  name: string;
  calls: number;
  noVerdict: number;
  verdicts: { violating: VerdictCounts; compliant: VerdictCounts };
  callLevel: { missedViolations: Rate; falseAlarms: Rate; reviewRate: Rate };
  policies: PolicyEval[];
  micro: { precision: Rate; recall: Rate; f1: number | null };
}

interface Percentiles {
  p50: number | null;
  p95: number | null;
  p99: number | null;
}

export interface FinalReport {
  input: { sources: string[]; records: number; blankLines: number };
  verdicts: { total: number } & VerdictCounts;
  dlq: { total: number; byReason: Record<string, number> };
  duplicates: number;
  interventions: { total: number };
  conservation: { ok: boolean; ingested: number; verdicts: number; dlq: number; duplicates: number };
  performance: { wallMs: number; callsPerSec: number; turnsPerSec: number; perTurnMicros: Percentiles; perCallMs: Percentiles };
  evaluation: SetEval[];
}

export interface CallDetail {
  call: Call;
  verdict: Verdict;
  interventions: { policyId: PolicyId; turnIndex: number | null; quote: string }[];
}

export type Connection = "connecting" | "live" | "reconnecting";

export interface AuditState {
  connection: Connection;
  run: RunInfo | null;
  policies: PolicyInfo[];
  counters: Counters | null;
  /** Newest first, capped at FEED_LIMIT. */
  feed: FeedItem[];
  /** Verdicts made in each second of the run: throughput over time. */
  perSecond: number[];
  final: FinalReport | null;
}

export const FEED_LIMIT = 1000;

interface Snapshot {
  run: RunInfo;
  policies: PolicyInfo[];
  counters: Counters;
  feed: FeedItem[];
  /** Verdicts in each second of the whole run. The feed holds only the latest calls, so a page opened late needs this. */
  perSecond?: number[];
  final: FinalReport | null;
}

type Action =
  | { type: "snapshot"; snapshot: Snapshot }
  | { type: "verdicts"; items: FeedItem[]; counters: Counters }
  | { type: "done"; final: FinalReport }
  | { type: "connection"; connection: Connection };

function bucket(perSecond: number[], items: readonly FeedItem[]): number[] {
  const out = perSecond.slice();
  for (const item of items) {
    const s = Math.floor(item.t / 1000);
    while (out.length <= s) out.push(0);
    out[s]!++;
  }
  return out;
}

function reduce(state: AuditState, action: Action): AuditState {
  switch (action.type) {
    case "snapshot": {
      const { run, policies, counters, feed, final, perSecond } = action.snapshot;
      return { connection: "live", run, policies, counters, feed: [...feed].reverse(), perSecond: perSecond ? [...perSecond] : bucket([], feed), final };
    }
    case "verdicts": {
      const newestFirst = [...action.items].reverse();
      return {
        ...state,
        counters: action.counters,
        feed: [...newestFirst, ...state.feed].slice(0, FEED_LIMIT),
        perSecond: bucket(state.perSecond, action.items),
      };
    }
    case "done":
      return { ...state, final: action.final };
    case "connection":
      return { ...state, connection: action.connection };
  }
}

const INITIAL: AuditState = { connection: "connecting", run: null, policies: [], counters: null, feed: [], perSecond: [], final: null };

/**
 * Subscribes to /events. Verdicts can arrive hundreds of times a second, so they are queued and applied
 * once per animation frame, keeping the page responsive however fast the audit runs.
 */
export function useAuditStream(): AuditState {
  const [state, dispatch] = useReducer(reduce, INITIAL);
  const queue = useRef<{ items: FeedItem[]; counters: Counters | null }>({ items: [], counters: null });
  const frame = useRef<number | null>(null);

  useEffect(() => {
    const source = new EventSource("events");
    const flush = () => {
      frame.current = null;
      const { items, counters } = queue.current;
      queue.current = { items: [], counters: null };
      if (items.length && counters) dispatch({ type: "verdicts", items, counters });
    };
    source.addEventListener("snapshot", (e) => {
      queue.current = { items: [], counters: null };
      dispatch({ type: "snapshot", snapshot: JSON.parse((e as MessageEvent<string>).data) as Snapshot });
    });
    source.addEventListener("verdict", (e) => {
      const { item, counters } = JSON.parse((e as MessageEvent<string>).data) as { item: FeedItem; counters: Counters };
      queue.current.items.push(item);
      queue.current.counters = counters;
      frame.current ??= requestAnimationFrame(flush);
    });
    source.addEventListener("done", (e) => {
      flush();
      dispatch({ type: "done", final: (JSON.parse((e as MessageEvent<string>).data) as { final: FinalReport }).final });
    });
    source.onerror = () => dispatch({ type: "connection", connection: "reconnecting" });
    return () => {
      source.close();
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    };
  }, []);

  return state;
}

export async function fetchCall(callId: string, signal?: AbortSignal): Promise<CallDetail> {
  const res = await fetch(`api/call?id=${encodeURIComponent(callId)}`, { signal });
  if (!res.ok) throw new Error(res.status === 404 ? "This call is not on the server (it may have been sent to the DLQ)." : `Request failed (${res.status})`);
  return (await res.json()) as CallDetail;
}
