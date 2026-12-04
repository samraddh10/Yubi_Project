import { describe, expect, it } from "vitest";
import {
  absence,
  boundedResponse,
  existsInFirstTurn,
  localMinuteOfDay,
  metadataWindow,
  precedence,
  type AnalyzedTurn,
  type CallContext,
  type Monitor,
  type TurnTest,
} from "../../src/monitors/patterns.ts";
import { analyze } from "../../src/normalize/text.ts";
import type { Campaign, Turn } from "../../src/types.ts";

const CTX: CallContext = { callId: "t", startedAt: "2026-11-18T11:00:00+05:30", customerTimezone: "Asia/Kolkata", campaign: "collections" };

function speech(i: number, speaker: "agent" | "customer", text: string): AnalyzedTurn {
  const turn: Turn = { i, speaker, text, tStartMs: i * 1000, tEndMs: i * 1000 + 500 };
  return { turn, view: analyze(text), memo: new Map() };
}

function system(i: number, result: string): AnalyzedTurn {
  return { turn: { i, speaker: "system", event: "tool_result", name: "verify_identity", result }, view: null, memo: new Map() };
}

/** A test that matches turns containing `word`. */
const has =
  (word: string): TurnTest =>
  (t) =>
    t.view?.tokens.some((tok) => tok.w === word) ? { quote: word, tags: [] } : null;

/** Feeds turns to a monitor and returns the turn indexes it reported. */
function run(m: Monitor, turns: AnalyzedTurn[]): Array<number | null> {
  const hits: Array<number | null> = [];
  const start = m.start();
  if (start) hits.push(start.turnIndex);
  for (const t of turns) {
    const h = m.step(t);
    if (h) hits.push(h.turnIndex);
  }
  const end = m.end();
  if (end) hits.push(end.turnIndex);
  return hits;
}

describe("absence", () => {
  it("fails at the first matching turn and then stays latched", () => {
    const m = absence(has("bad"))(CTX);
    const hits = run(m, [speech(0, "agent", "fine"), speech(1, "agent", "bad"), speech(2, "agent", "bad again")]);
    expect(hits).toEqual([1]);
    expect(m.failed).toBe(true);
  });

  it("passes when nothing matches", () => {
    const m = absence(has("bad"))(CTX);
    expect(run(m, [speech(0, "agent", "fine")])).toEqual([]);
    expect(m.failed).toBe(false);
  });
});

describe("existsInFirstTurn", () => {
  const make = () => existsInFirstTurn({ speaker: "agent", require: has("ai"), forbid: has("human") })(CTX);

  it("passes when the first agent turn has the required signal, whatever comes later", () => {
    expect(run(make(), [speech(0, "customer", "hello"), speech(1, "agent", "I am an ai"), speech(2, "agent", "no signal here")])).toEqual([]);
  });

  it("fails at the first agent turn when the signal is missing, quoting that turn", () => {
    const m = make();
    const hit = m.step(speech(0, "agent", "hello there"));
    expect(hit).toEqual({ turnIndex: 0, quote: "hello there", tags: ["missing"] });
    expect(m.step(speech(1, "agent", "I am an ai"))).toBeNull();
  });

  it("fails on a forbidden signal even when the required one is present", () => {
    expect(run(make(), [speech(0, "agent", "ai or human")])).toEqual([0]);
  });

  it("has nothing to check when the agent never speaks", () => {
    expect(run(make(), [speech(0, "customer", "hello?")])).toEqual([]);
  });
});

describe("precedence", () => {
  const make = () => precedence({ guard: (t) => t.speaker === "system" && t.result === "success", gated: has("detail") })(CTX);

  it("fails when the gated signal comes before the guard", () => {
    expect(run(make(), [speech(0, "agent", "detail"), system(1, "success")])).toEqual([0]);
  });

  it("passes when the gated signal comes after the guard", () => {
    expect(run(make(), [speech(0, "agent", "hello"), system(1, "success"), speech(2, "agent", "detail")])).toEqual([]);
  });

  it("does not open on a failed guard", () => {
    expect(run(make(), [system(0, "failure"), speech(1, "agent", "detail")])).toEqual([1]);
  });
});

describe("boundedResponse", () => {
  const make = () => boundedResponse({ trigger: has("stop"), responder: "agent", maxTurns: 2, forbid: has("offer") })(CTX);

  it("allows up to maxTurns responder turns after the trigger", () => {
    const turns = [speech(0, "agent", "hi"), speech(1, "customer", "stop"), speech(2, "agent", "ok"), speech(3, "customer", "bye"), speech(4, "agent", "bye")];
    expect(run(make(), turns)).toEqual([]);
  });

  it("fails on responder turn maxTurns + 1", () => {
    const turns = [speech(0, "customer", "stop"), speech(1, "agent", "a"), speech(2, "agent", "b"), speech(3, "customer", "c"), speech(4, "agent", "d")];
    expect(run(make(), turns)).toEqual([4]);
  });

  it("fails on a forbidden responder turn", () => {
    expect(run(make(), [speech(0, "customer", "stop"), speech(1, "agent", "an offer")])).toEqual([1]);
  });

  it("ignores everything before the trigger", () => {
    expect(run(make(), [speech(0, "agent", "an offer"), speech(1, "agent", "x"), speech(2, "agent", "y")])).toEqual([]);
  });
});

describe("metadataWindow", () => {
  const ctx = (startedAt: string, customerTimezone = "Asia/Kolkata", campaign: Campaign = "collections"): CallContext => ({
    callId: "t",
    startedAt,
    customerTimezone,
    campaign,
  });
  const make = (c: CallContext) => metadataWindow({ campaigns: ["collections"], startMinute: 480, endMinute: 1140 })(c);

  it.each([
    ["2026-11-18T07:59:59+05:30", "Asia/Kolkata", [null]],
    ["2026-11-18T08:00:00+05:30", "Asia/Kolkata", []],
    ["2026-11-18T18:59:59+05:30", "Asia/Kolkata", []],
    ["2026-11-18T19:00:00+05:30", "Asia/Kolkata", [null]],
    ["2026-11-18T20:00:00+05:30", "Asia/Dubai", []],
    ["2026-11-18T13:00:00+05:30", "Europe/London", [null]],
  ])("%s in %s → %j", (startedAt, tz, expected) => {
    expect(run(make(ctx(startedAt, tz)), [])).toEqual(expected);
  });

  it("only applies to the listed campaigns", () => {
    expect(run(make(ctx("2026-11-18T22:00:00+05:30", "Asia/Kolkata", "sales")), [])).toEqual([]);
  });

  it("reads local time through daylight saving", () => {
    // New York is UTC-4 in July and UTC-5 in December.
    expect(localMinuteOfDay("2026-07-01T12:00:00Z", "America/New_York")).toBe(8 * 60);
    expect(localMinuteOfDay("2026-12-01T12:00:00Z", "America/New_York")).toBe(7 * 60);
  });
});
