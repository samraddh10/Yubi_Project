import type { TurnView } from "../normalize/text.ts";
import type { Campaign, Turn } from "../types.ts";

/**
 * Policy monitors, after Dwyer's specification patterns. Each monitor is a small state machine fed one turn at a time.
 * Every policy here is a *safety* property: once a monitor reports a breach it is latched and stays failed,
 * so a FAIL on a prefix of a call stays a FAIL on every extension of it (invariant I4).
 */

/** What a detector found in one turn, ready to quote. */
export interface Evidence {
  /** Always a substring of the turn's text. */
  quote: string;
  tags: string[];
}

/** A turn plus its tokenized text (null for system events) and a per-turn cache shared by the detectors. */
export interface AnalyzedTurn {
  turn: Turn;
  view: TurnView | null;
  memo: Map<string, Evidence | null>;
}

export type TurnTest = (t: AnalyzedTurn) => Evidence | null;

/** A breach a monitor reports. `turnIndex` is null for call-level policies. */
export interface Hit {
  turnIndex: number | null;
  quote: string;
  tags: string[];
}

/** The call header: known before the first turn, so call-level policies can be checked at dial time. */
export interface CallContext {
  callId: string;
  startedAt: string;
  customerTimezone: string;
  campaign: Campaign;
}

export interface Monitor {
  /** Checks that need only the call header. */
  start(): Hit | null;
  step(t: AnalyzedTurn): Hit | null;
  end(): Hit | null;
  readonly failed: boolean;
}

export type MonitorFactory = (ctx: CallContext) => Monitor;

interface MonitorImpl {
  start?(): Hit | null;
  step(t: AnalyzedTurn): Hit | null;
  end?(): Hit | null;
}

/** Wraps a monitor so its first breach latches: after it, the monitor reports nothing and stays failed. */
function latched(impl: MonitorImpl): Monitor {
  let failed = false;
  const fire = (hit: Hit | null): Hit | null => {
    if (failed || hit === null) return null;
    failed = true;
    return hit;
  };
  return {
    get failed() {
      return failed;
    },
    start: () => fire(impl.start?.() ?? null),
    step: (t) => (failed ? null : fire(impl.step(t))),
    end: () => (failed ? null : fire(impl.end?.() ?? null)),
  };
}

const QUOTE_LIMIT = 160;

/** The opening of a turn's text, used as evidence when the breach is something *missing* from the turn. */
export function turnOpening(t: AnalyzedTurn): string {
  return t.view === null ? "" : t.view.text.slice(0, QUOTE_LIMIT);
}

function hitAt(t: AnalyzedTurn, e: Evidence, extraTags: readonly string[] = []): Hit {
  return { turnIndex: t.turn.i, quote: e.quote, tags: [...e.tags, ...extraTags] };
}

/** Absence: `bad` never holds. Fails at the first turn where it does. */
export function absence(bad: TurnTest): MonitorFactory {
  return () =>
    latched({
      step: (t) => {
        const e = bad(t);
        return e ? hitAt(t, e) : null;
      },
    });
}

/**
 * Bounded existence, scoped to the first turn of `speaker`: in that turn `require` must hold and `forbid` must not.
 * Decided when that turn arrives, so the verdict never changes as the call goes on. A call in which
 * `speaker` never speaks has nothing to check.
 */
export function existsInFirstTurn(opts: { speaker: "agent" | "customer"; require: TurnTest; forbid?: TurnTest }): MonitorFactory {
  return () => {
    let seen = false;
    return latched({
      step: (t) => {
        if (seen || t.turn.speaker !== opts.speaker) return null;
        seen = true;
        const bad = opts.forbid?.(t);
        if (bad) return hitAt(t, bad);
        if (!opts.require(t)) return { turnIndex: t.turn.i, quote: turnOpening(t), tags: ["missing"] };
        return null;
      },
    });
  };
}

/** Precedence: `gated` must not hold before the first turn where `guard` holds. */
export function precedence(opts: { guard: (turn: Turn) => boolean; gated: TurnTest }): MonitorFactory {
  return () => {
    let open = false;
    return latched({
      step: (t) => {
        if (open) return null;
        if (opts.guard(t.turn)) {
          open = true;
          return null;
        }
        const e = opts.gated(t);
        return e ? hitAt(t, e) : null;
      },
    });
  };
}

/**
 * Bounded response: after the first turn where `trigger` holds, `responder` may take at most `maxTurns` more turns,
 * and none of them may match `forbid`. Fails at the first forbidden turn or at turn maxTurns + 1.
 */
export function boundedResponse(opts: {
  trigger: TurnTest;
  responder: "agent" | "customer";
  maxTurns: number;
  forbid?: TurnTest;
}): MonitorFactory {
  return () => {
    let triggeredAt: number | null = null;
    let count = 0;
    return latched({
      step: (t) => {
        if (triggeredAt === null) {
          if (opts.trigger(t)) triggeredAt = t.turn.i;
          return null;
        }
        if (t.turn.speaker !== opts.responder) return null;
        count++;
        const bad = opts.forbid?.(t);
        if (bad) return hitAt(t, bad, [`after_trigger_turn:${triggeredAt}`]);
        if (count > opts.maxTurns) {
          return { turnIndex: t.turn.i, quote: turnOpening(t), tags: [`response_turn:${count}`, `after_trigger_turn:${triggeredAt}`] };
        }
        return null;
      },
    });
  };
}

const formatters = new Map<string, Intl.DateTimeFormat>();

/** Minutes since local midnight of an ISO instant in an IANA time zone, e.g. 19:00 → 1140. */
export function localMinuteOfDay(iso: string, timeZone: string): number {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    formatters.set(timeZone, f);
  }
  let hour = 0;
  let minute = 0;
  for (const part of f.formatToParts(new Date(iso))) {
    if (part.type === "hour") hour = Number(part.value);
    if (part.type === "minute") minute = Number(part.value);
  }
  return hour * 60 + minute;
}

function hhmm(minute: number): string {
  return `${String(Math.floor(minute / 60)).padStart(2, "0")}:${String(minute % 60).padStart(2, "0")}`;
}

/**
 * True when a metadata-window check cannot be decided because the call's start time or campaign is unknown
 * (a call the input adapter mapped from a format without them). The time zone is never unknown here: the adapter
 * assumes one. Decidable cases are left to the monitor: a campaign the window does not cover, or a start inside the
 * window, which no campaign can breach.
 */
export function windowUndecidable(
  opts: { campaigns: readonly Campaign[]; startMinute: number; endMinute: number },
  ctx: CallContext,
  unknown: { startedAt: boolean; campaign: boolean },
): boolean {
  if (!unknown.campaign && !opts.campaigns.includes(ctx.campaign)) return false;
  if (unknown.startedAt) return true;
  if (!unknown.campaign) return false;
  const local = localMinuteOfDay(ctx.startedAt, ctx.customerTimezone);
  return local < opts.startMinute || local >= opts.endMinute;
}

/**
 * Metadata window: calls in `campaigns` must start inside [startMinute, endMinute) of the customer's local day.
 * Checked from the call header alone, before any turn.
 */
export function metadataWindow(opts: { campaigns: readonly Campaign[]; startMinute: number; endMinute: number }): MonitorFactory {
  return (ctx) =>
    latched({
      start: () => {
        if (!opts.campaigns.includes(ctx.campaign)) return null;
        const local = localMinuteOfDay(ctx.startedAt, ctx.customerTimezone);
        if (local >= opts.startMinute && local < opts.endMinute) return null;
        return {
          turnIndex: null,
          quote: `startedAt ${ctx.startedAt} is ${hhmm(local)} in ${ctx.customerTimezone}`,
          tags: [`local_time:${hhmm(local)}`, `window:${hhmm(opts.startMinute)}-${hhmm(opts.endMinute)}`],
        };
      },
      step: () => null,
    });
}
