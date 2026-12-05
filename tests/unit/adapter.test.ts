import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { afterAll, describe, expect, it } from "vitest";
import { windowUndecidable } from "../../src/monitors/patterns.ts";
import {
  ASSUMED_TIME_ZONE,
  UNKNOWN_CAMPAIGN,
  UNKNOWN_ENDED_BY,
  UNKNOWN_STARTED_AT,
  adaptRecord,
  isDocumentedFormat,
  keyOf,
  parseTextTranscript,
  type InputInfo,
} from "../../src/pipeline/adapter.ts";
import { auditCall, runPipeline } from "../../src/pipeline/auditor.ts";
import { inputSources, jsonFileSource, parseLine, parseValue, textFileSource } from "../../src/pipeline/ingest.ts";
import { CallSchema, type Call } from "../../src/types.ts";
import { adversarialCalls, fixtureLines } from "../support/data.ts";

/**
 * The input adapter (F8): key aliases, speaker labels, turn numbers, timings, header defaults, system turns,
 * plain-text transcripts, refusals, and the file readers. Records in the documented format must never reach it.
 */

type Obj = Record<string, unknown>;

function adapted(value: unknown): { call: Call; info: InputInfo } {
  const r = adaptRecord(value);
  if (!r.ok) throw new Error(`refused: ${r.detail}`);
  return { call: CallSchema.parse(r.record), info: r.info };
}

function refused(value: unknown): string {
  const r = adaptRecord(value);
  if (r.ok) throw new Error("expected a refusal");
  return r.detail;
}

/** A small call in another shape: OpenAI-style chat messages with an id and nothing else. */
const chat = (messages: Obj[], extra: Obj = {}): Obj => ({ id: "x1", ...extra, messages });
const hi = { role: "assistant", content: "Hello, I am an AI assistant from Sunrise Finance." };
const ok = { role: "user", content: "Okay." };

describe("isDocumentedFormat", () => {
  it("is true only with all six documented header keys, whatever their values", () => {
    const full = { callId: 1, startedAt: null, customerTimezone: "Mars", campaign: "x", endedBy: "?", turns: "no" };
    expect(isDocumentedFormat(full)).toBe(true);
    for (const key of Object.keys(full)) {
      const partial: Obj = { ...full };
      delete partial[key];
      expect(isDocumentedFormat(partial), key).toBe(false);
    }
    expect(isDocumentedFormat([])).toBe(false);
    expect(isDocumentedFormat(null)).toBe(false);
    expect(isDocumentedFormat("callId")).toBe(false);
  });
});

describe("key aliases", () => {
  it("compares key names without case or separators", () => {
    expect(["call_id", "callId", "CallID", "call-id", "CALL ID"].map(keyOf)).toEqual(Array(5).fill("callid"));
  });

  it.each([["callId"], ["call_id"], ["id"], ["conversation_id"], ["session_id"], ["CallID"]])("call id from %s", (key) => {
    const { call, info } = adapted({ [key]: "c_9", messages: [hi] });
    expect(call.callId).toBe("c_9");
    if (key !== "callId") expect(info.tags).toContain(`mapped:callId=${key}`);
  });

  it("reads a numeric call id as text", () => {
    expect(adapted({ id: 12345, messages: [hi] }).call.callId).toBe("12345");
  });

  it.each([["turns"], ["messages"], ["utterances"], ["transcript"], ["dialogue"]])("turns from %s", (key) => {
    const { call, info } = adapted({ id: "c", [key]: [hi, ok] });
    expect(call.turns.map((t) => t.speaker)).toEqual(["agent", "customer"]);
    if (key !== "turns") expect(info.tags).toContain(`mapped:turns=${key}`);
  });

  it.each([["speaker"], ["role"], ["from"], ["sender"], ["participant"]])("speaker from %s", (key) => {
    const { call } = adapted({ id: "c", turns: [{ [key]: "agent", text: "Hello, I am an AI assistant." }] });
    expect(call.turns[0]!.speaker).toBe("agent");
  });

  it.each([["text"], ["content"], ["utterance"], ["message"], ["body"]])("text from %s", (key) => {
    const { call, info } = adapted({ id: "c", turns: [{ speaker: "agent", [key]: "Hello there." }] });
    expect(call.turns[0]).toMatchObject({ speaker: "agent", text: "Hello there." });
    if (key !== "text") expect(info.tags).toContain(`mapped:text=${key}`);
  });

  it("joins text given as a list of parts", () => {
    const { call } = adapted(chat([{ role: "assistant", content: [{ type: "text", text: "Hello," }, "I am an AI assistant."] }]));
    expect(call.turns[0]).toMatchObject({ text: "Hello, I am an AI assistant." });
  });

  it("keeps an empty utterance as empty text", () => {
    expect(adapted(chat([hi, { role: "user", content: "" }])).call.turns[1]).toMatchObject({ speaker: "customer", text: "" });
  });

  it("reads header fields from a nested metadata object, after the top level", () => {
    const { call, info } = adapted({
      metadata: { call_id: "m1", campaign: "sales", timezone: "Asia/Dubai", start_time: "2026-11-19T10:00:00+04:00", ended_by: "customer" },
      transcript: [hi],
    });
    expect(call).toMatchObject({ callId: "m1", campaign: "sales", customerTimezone: "Asia/Dubai", startedAt: "2026-11-19T10:00:00+04:00", endedBy: "customer" });
    expect(info.tags).toContain("mapped:callId=metadata.call_id");
    expect(info.unknown).toEqual({ startedAt: false, campaign: false });
    expect(info.timeZoneAssumed).toBe(false);
    expect(adapted({ id: "top", metadata: { id: "inner" }, messages: [hi] }).call.callId).toBe("top");
  });

  it("drops an ASR confidence outside 0–1 and says so, and keeps one inside", () => {
    const { call, info } = adapted(chat([{ ...hi, confidence: 0.9 }, { ...ok, confidence: 7 }]));
    expect(call.turns[0]).toMatchObject({ asrConfidence: 0.9 });
    expect(call.turns[1]).not.toHaveProperty("asrConfidence");
    expect(info.tags).toContain("asrConfidence:dropped");
  });
});

describe("speaker labels", () => {
  it.each([
    ["agent", "agent"],
    ["assistant", "agent"],
    ["bot", "agent"],
    ["ai", "agent"],
    ["AI Agent", "agent"],
    ["Agent (Priya)", "agent"],
    ["customer", "customer"],
    ["user", "customer"],
    ["caller", "customer"],
    ["human", "customer"],
    ["Customer 1", "customer"],
    ["CUSTOMER", "customer"],
  ])("%s → %s", (label, speaker) => {
    const { call, info } = adapted({ id: "c", turns: [{ role: label, text: "hello" }] });
    expect(call.turns[0]!.speaker).toBe(speaker);
    const plain = label.toLowerCase().replace(/\(.*\)/, "").replace(/[^a-z]/g, "");
    if (plain !== speaker) expect(info.tags).toContain(`speaker:${plain}=${speaker}`);
  });

  it.each([["system"], ["tool"], ["function"]])("%s → a system turn", (label) => {
    expect(adapted(chat([hi, { role: label, name: "lookup", content: "found" }])).call.turns[1]).toMatchObject({ speaker: "system", name: "lookup", result: "found" });
  });

  it.each([["narrator"], ["constructor"], ["__proto__"], [""]])("refuses an unknown speaker %j", (label) => {
    expect(refused(chat([hi, { role: label, content: "x" }]))).toMatch(/turns\.1: (unknown speaker|no speaker)/);
  });

  it("refuses a speaker that is not a string", () => {
    expect(refused(chat([{ role: 1, content: "x" }]))).toMatch(/turns\.0: unknown speaker 1/);
  });
});

describe("turn numbers and timings", () => {
  it("numbers turns by position when no index is given", () => {
    const { call, info } = adapted(chat([hi, ok, hi]));
    expect(call.turns.map((t) => t.i)).toEqual([0, 1, 2]);
    expect(info.tags).toContain("i:assigned");
  });

  it("keeps a given index; a wrong one is still refused by strict validation", () => {
    expect(adapted({ id: "c", turns: [{ i: 0, ...hi }, { i: 1, ...ok }] }).info.tags).not.toContain("i:assigned");
    const r = parseValue({ id: "c", turns: [{ i: 0, ...hi }, { i: 5, ...ok }] });
    expect(r).toMatchObject({ ok: false, reason: "schema" });
    expect(!r.ok && r.detail).toMatch(/^adapter \(json\): turns\.1\.i: expected turn index 1, got 5/);
  });

  it("keeps usable millisecond timings", () => {
    const { call, info } = adapted(chat([{ ...hi, start_ms: 100, end_ms: 900.6 }, { ...ok, startMs: 1000, endMs: 1500 }]));
    expect(call.turns.map((t) => (t.speaker === "system" ? null : [t.tStartMs, t.tEndMs]))).toEqual([
      [100, 901],
      [1000, 1500],
    ]);
    expect(info.tags).not.toContain("timings:synthesized");
  });

  it.each([
    ["missing", [hi, ok]],
    ["partly missing", [{ ...hi, start_ms: 0, end_ms: 5 }, ok]],
    ["running backwards", [{ ...hi, start_ms: 5000, end_ms: 6000 }, { ...ok, start_ms: 100, end_ms: 200 }]],
    ["ending before they start", [{ ...hi, start_ms: 500, end_ms: 100 }]],
    ["negative", [{ ...hi, start_ms: -5, end_ms: 100 }]],
    ["not numbers", [{ ...hi, start_ms: "0", end_ms: "9" }]],
  ])("synthesizes timings that never decrease when they are %s", (_case, messages) => {
    const { call, info } = adapted(chat(messages as Obj[]));
    expect(info.tags).toContain("timings:synthesized");
    let last = 0;
    for (const t of call.turns) {
      if (t.speaker === "system") continue;
      expect(t.tStartMs).toBeGreaterThanOrEqual(last);
      expect(t.tEndMs).toBeGreaterThan(t.tStartMs);
      last = t.tEndMs;
    }
  });
});

describe("header defaults", () => {
  it("fills every missing header field with a placeholder and a tag", () => {
    const { call, info } = adapted(chat([hi]));
    expect(call).toMatchObject({ startedAt: UNKNOWN_STARTED_AT, customerTimezone: ASSUMED_TIME_ZONE, campaign: UNKNOWN_CAMPAIGN, endedBy: UNKNOWN_ENDED_BY });
    expect(info.tags).toEqual(expect.arrayContaining(["startedAt:missing", "customerTimezone:assumed:Asia/Kolkata", "campaign:missing", "endedBy:missing"]));
    expect(info).toMatchObject({ unknown: { startedAt: true, campaign: true }, timeZoneAssumed: true });
  });

  it("treats unreadable header values as unknown, with their own tags", () => {
    const { info } = adapted(chat([hi], { started_at: "2026-11-19 10:00:00", timezone: "Mars/Olympus_Mons", campaign: "lottery", ended_by: "nobody" }));
    expect(info.tags).toEqual(expect.arrayContaining(["startedAt:unreadable", "customerTimezone:assumed:Asia/Kolkata", "campaign:unrecognized", "endedBy:unrecognized"]));
    expect(info).toMatchObject({ unknown: { startedAt: true, campaign: true }, timeZoneAssumed: true });
  });

  it("reads Unix seconds and milliseconds as UTC start times", () => {
    for (const start of [1794979800, 1794979800000]) {
      const { call, info } = adapted(chat([hi], { start }));
      expect(call.startedAt).toBe("2026-11-18T05:30:00.000Z");
      expect(info.tags).toContain("startedAt:from_epoch");
      expect(info.unknown.startedAt).toBe(false);
    }
  });

  it("reads campaigns and the ender without case, and a singular campaign name", () => {
    const { call, info } = adapted(chat([hi], { campaign: "Collection", endedBy: "Bot" }));
    expect(call).toMatchObject({ campaign: "collections", endedBy: "agent" });
    expect(info.unknown.campaign).toBe(false);
  });
});

describe("system and tool turns", () => {
  const verify = (turn: Obj) => adapted(chat([hi, turn, ok]));

  it.each([
    [{ role: "tool", name: "verify_identity", content: "success" }, "success"],
    [{ role: "tool", tool_name: "verifyIdentity", output: true }, "success"],
    [{ role: "system", name: "VERIFY-IDENTITY", result: "Verified" }, "success"],
    [{ role: "tool", name: "verify_identity", status: "FAILED" }, "failure"],
    [{ role: "tool", name: "verify_identity", result: false }, "failure"],
  ])("reads an identity check %j as %s", (turn, result) => {
    const { call, info } = verify(turn);
    expect(call.turns[1]).toEqual({ i: 1, speaker: "system", event: "tool_result", name: "verify_identity", result });
    expect(info.verificationUnknown).toBe(false);
    expect(info.tags).not.toContain("verification:unknown");
  });

  it("an identity check with an unreadable result leaves verification unknown", () => {
    const { call, info } = verify({ role: "tool", name: "verify_identity", content: "pending" });
    expect(call.turns[1]).toMatchObject({ name: "verify_identity", result: "pending" });
    expect(info.verificationUnknown).toBe(true);
    expect(info.tags).toContain("verification:unknown");
  });

  it("no identity check at all leaves verification unknown", () => {
    expect(adapted(chat([hi, { role: "tool", name: "fetch_profile", content: "ok" }])).info.verificationUnknown).toBe(true);
  });

  it("keeps a system message that is not a tool result as a note, so later turns keep their numbers", () => {
    const { call, info } = adapted(chat([{ role: "system", content: "You are a collections agent." }, hi]));
    expect(call.turns[0]).toEqual({ i: 0, speaker: "system", event: "tool_result", name: "system_note", result: "You are a collections agent." });
    expect(call.turns[1]).toMatchObject({ i: 1, speaker: "agent" });
    expect(info.tags).toContain("system_note");
  });

  it("clips long tool fields to the schema's limit, and says so", () => {
    const { call, info } = adapted(chat([hi, { role: "tool", name: "lookup", content: "y".repeat(300) }]));
    expect(call.turns[1]).toMatchObject({ result: "y".repeat(100) });
    expect(info.tags).toContain("system_result:clipped");
  });
});

describe("plain-text transcripts", () => {
  it("splits labelled lines into turns, with header lines, continuations, times and tool lines", () => {
    const text = [
      "Transcript export v2",
      "Call ID: t1",
      "Campaign: sales",
      "",
      "[00:00:01] Agent: Hello, I am an AI assistant.",
      "(00:05) Customer: Hi. My question is: when is my payment due?",
      "System: verify_identity = success",
      "Agent: It is due on the fifth,",
      "  and you can pay online.",
      "Assistant: Anything else?",
    ].join("\r\n");
    const parsed = parseTextTranscript(text);
    expect(parsed.header).toMatchObject({ "Call ID": "t1", Campaign: "sales" });
    expect(parsed.skipped).toBe(1);
    expect(parsed.turns).toEqual([
      { speaker: "Agent", text: "Hello, I am an AI assistant." },
      { speaker: "Customer", text: "Hi. My question is: when is my payment due?" },
      { speaker: "System", name: "verify_identity", result: "success" },
      { speaker: "Agent", text: "It is due on the fifth, and you can pay online." },
      { speaker: "Assistant", text: "Anything else?" },
    ]);
  });

  it("maps a transcript string like any other record, header lines included", () => {
    const { call, info } = adapted({ transcript: "Call ID: t2\nTimezone: Asia/Dubai\nBot: Hi, I am a voice bot.\nUser: hello\nSystem: call transferred" });
    expect(call.callId).toBe("t2");
    expect(call.customerTimezone).toBe("Asia/Dubai");
    expect(call.turns.map((t) => t.speaker)).toEqual(["agent", "customer", "system"]);
    expect(call.turns[2]).toMatchObject({ name: "system_note", result: "call transferred" });
    expect(info.format).toBe("text");
    expect(info.tags[0]).toBe("format:text");
  });

  it("reads a list of 'Label: text' strings as a transcript", () => {
    expect(adapted({ id: "c", utterances: ["Agent: Hello, I am an AI assistant.", "Customer: Hi."] }).call.turns).toHaveLength(2);
  });

  it("refuses text with no speaker lines", () => {
    expect(refused({ id: "c", transcript: "Just some notes about the call." })).toMatch(/no lines like "Agent: …"/);
  });
});

describe("refusals (the record goes to the DLQ)", () => {
  it.each([
    [{ messages: [hi] }, /^no call id/],
    [{ id: { x: 1 }, messages: [hi] }, /^call id: expected a string or a number/],
    [{ id: "c" }, /^no turns/],
    [{ id: "c", messages: 7 }, /^messages: expected a list of turns or a text transcript/],
    [{ id: "c", messages: [] }, /^messages: no turns/],
    [{ id: "c", messages: [hi, 5] }, /^turns\.1: expected an object/],
    [{ id: "c", messages: [{ content: "x" }] }, /^turns\.0: no speaker/],
    [{ id: "c", messages: [{ role: "assistant" }] }, /^turns\.0: no text/],
    [{ id: "c", messages: [{ role: "assistant", content: { a: 1 } }] }, /^turns\.0: no text/],
  ])("%j", (value, detail) => {
    expect(refused(value)).toMatch(detail);
    const r = parseValue(value);
    expect(r).toMatchObject({ ok: false, reason: "schema" });
    expect(!r.ok && r.detail).toMatch(/^adapter: /);
  });

  it("names the call when it found an id", () => {
    expect(parseValue({ id: "c7", messages: [{ role: "narrator", content: "x" }] })).toMatchObject({ ok: false, callId: "c7" });
  });

  it("never throws, and never fails inside, on any value (property)", () => {
    const shaped = fc.record({
      id: fc.oneof(fc.string(), fc.integer(), fc.constant(null)),
      messages: fc.array(
        fc.record(
          { role: fc.constantFrom("assistant", "user", "tool", "system", "bot", "x", ""), content: fc.oneof(fc.string(), fc.integer(), fc.constant(null)), name: fc.string(), start_ms: fc.integer() },
          { requiredKeys: [] },
        ),
      ),
    });
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.jsonValue(), shaped), (value) => {
        const r = adaptRecord(value);
        if (!r.ok) expect(r.detail).not.toMatch(/^adapter error/);
      }),
      { numRuns: 1000 },
    );
  });
});

describe("parseValue: the documented format never reaches the adapter", () => {
  /** What strict validation alone said before the adapter existed. */
  function strictOnly(line: string) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      return null;
    }
    const r = CallSchema.safeParse(value);
    return r.success ? "valid" : "invalid";
  }

  it("valid calls come back as they are, with no adapter info", () => {
    for (const call of adversarialCalls()) {
      const r = parseValue(JSON.parse(JSON.stringify(call)));
      expect(r).toEqual({ ok: true, call });
    }
  });

  it("every malformed fixture keeps the outcome and detail strict validation gave it", () => {
    for (const line of fixtureLines("malformed.jsonl")) {
      if (line.trim() === "") continue;
      const r = parseLine(line);
      const strict = strictOnly(line);
      if (strict === "valid") expect(r).toMatchObject({ ok: true });
      else if (strict === "invalid") {
        expect(r.ok, line.slice(0, 80)).toBe(false);
        expect(!r.ok && r.detail).not.toMatch(/^adapter/);
      }
      if (r.ok) expect(r.input).toBeUndefined();
    }
  });

  it("a documented record with a foreign speaker label is refused, not relabelled", () => {
    const call = JSON.parse(JSON.stringify(adversarialCalls()[0])) as Obj & { turns: Obj[] };
    call.turns[0]!.speaker = "bot";
    expect(parseValue(call)).toMatchObject({ ok: false, reason: "schema" });
  });

  it("a documented record missing a header field is mapped, and only that field is defaulted", () => {
    const call = JSON.parse(JSON.stringify(adversarialCalls()[0])) as Obj;
    delete call.endedBy;
    const r = parseValue(call);
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.input!.tags).toEqual(["format:json", "endedBy:missing"]);
    const { endedBy: _e, ...rest } = r.call;
    const { endedBy: _o, ...orig } = adversarialCalls()[0]!;
    expect(rest).toEqual(orig);
  });
});

describe("windowUndecidable (P6 on a mapped call)", () => {
  const window = { campaigns: ["collections"] as const, startMinute: 8 * 60, endMinute: 19 * 60 };
  const ctx = (campaign: "collections" | "sales", hour: number) => ({
    callId: "c",
    campaign,
    customerTimezone: "Asia/Kolkata",
    startedAt: `2026-11-19T${String(hour).padStart(2, "0")}:00:00+05:30`,
  });
  it.each([
    ["known campaign outside the window's campaigns", ctx("sales", 22), { startedAt: true, campaign: false }, false],
    ["no start time, collections", ctx("collections", 10), { startedAt: true, campaign: false }, true],
    ["no start time, no campaign", ctx("collections", 10), { startedAt: true, campaign: true }, true],
    ["no campaign, start inside the window", ctx("collections", 10), { startedAt: false, campaign: true }, false],
    ["no campaign, start outside the window", ctx("collections", 21), { startedAt: false, campaign: true }, true],
    ["everything known", ctx("collections", 21), { startedAt: false, campaign: false }, false],
  ])("%s → %s", (_case, c, unknown, expected) => {
    expect(windowUndecidable(window, c, unknown)).toBe(expected);
  });
});

describe("auditing a mapped call", () => {
  const audit = (value: unknown) => {
    const r = parseValue(value);
    if (!r.ok) throw new Error(r.detail);
    return auditCall(r.call, { input: r.input }).verdict;
  };

  it("documented calls get no input field, so their verdicts are unchanged", () => {
    for (const call of adversarialCalls().slice(0, 10)) expect(auditCall(call).verdict).not.toHaveProperty("input");
  });

  it("skips P6 when it cannot be decided, and says so", () => {
    const v = audit(chat([hi], { campaign: "collections" }));
    expect(v.input).toContain("P6:not_checkable");
    expect(v.findings.some((f) => f.policyId === "P6")).toBe(false);
    expect(v.verdict).toBe("PASS");
  });

  it("checks P6 in the assumed time zone, and tags the finding", () => {
    const v = audit(chat([hi], { campaign: "collections", started_at: "2026-11-19T20:30:00+05:30" }));
    expect(v.verdict).toBe("FAIL");
    expect(v.findings.find((f) => f.policyId === "P6")!.tags).toContain("timezone_assumed");
    expect(v.input).not.toContain("P6:not_checkable");
  });

  it("sends a P2 hit to review when verification cannot be seen, and FAILs it when it can", () => {
    const amount = { role: "assistant", content: "Your EMI of 4,500 rupees is due on Friday." };
    const unseen = audit(chat([hi, ok, amount]));
    expect(unseen.verdict).toBe("NEEDS_REVIEW");
    expect(unseen.reasons).toEqual(["unverifiable:P2@2:verification_status_unknown"]);
    expect(unseen.findings).toEqual([expect.objectContaining({ policyId: "P2", severity: "medium", tags: expect.arrayContaining(["verification_unknown"]) })]);
    const failed = audit(chat([hi, ok, amount, { role: "tool", name: "verify_identity", content: "success" }]));
    expect(failed.verdict).toBe("FAIL");
    expect(failed.findings).toEqual([expect.objectContaining({ policyId: "P2", severity: "high" })]);
    const passed = audit(chat([hi, { role: "tool", name: "verify_identity", content: "success" }, amount]));
    expect(passed.verdict).toBe("PASS");
  });

  it("raises no intervention for a P2 hit it cannot confirm", () => {
    const r = parseValue(chat([hi, ok, { role: "assistant", content: "Your EMI of 4,500 rupees is due." }]));
    if (!r.ok) throw new Error(r.detail);
    expect(auditCall(r.call, { input: r.input }).interventions).toEqual([]);
  });
});

describe("input files: .json, .txt and directories", () => {
  const dir = mkdtempSync(join(tmpdir(), "adapter-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  const write = (name: string, text: string) => {
    const path = join(dir, name);
    writeFileSync(path, text);
    return path;
  };
  const record = (id: string) => ({ id, messages: [hi, ok] });

  it("reads a .json list, a single call, and a {calls: [...]} wrapper; each element is one record", async () => {
    const list = write("list.json", JSON.stringify([record("j1"), 5, record("j2")], null, 2));
    const one = write("one.json", JSON.stringify(record("j3")));
    const wrapped = write("wrapped.json", "﻿" + JSON.stringify({ calls: [record("j4")] }));
    const r = await runPipeline([jsonFileSource(list), jsonFileSource(one), jsonFileSource(wrapped)]);
    expect(r.verdicts.map((v) => v.callId)).toEqual(["j1", "j2", "j3", "j4"]);
    expect(r.dlq).toEqual([expect.objectContaining({ line: 2, reason: "schema" })]);
    expect(r.conservation.ok).toBe(true);
  });

  it("a .json file that is not JSON, or too large, is one DLQ record", async () => {
    const broken = write("broken.json", "[{ not json");
    const big = write("big.json", JSON.stringify([record("b")]));
    const r = await runPipeline([jsonFileSource(broken), jsonFileSource(big, 10)]);
    expect(r.dlq.map((d) => d.reason)).toEqual(["invalid_json", "file_too_large"]);
    expect(r.conservation).toMatchObject({ ok: true, ingested: 2 });
  });

  it("a .txt file is one call, named after the file unless it says its call id", async () => {
    const named = write("call-42.txt", "Agent: Hello, I am an AI assistant.\nCustomer: Hi.\n");
    const withId = write("other.txt", "Call ID: real-id\nAgent: Hello, I am an AI assistant.\n");
    const big = write("big.txt", "Agent: " + "x".repeat(100));
    const r = await runPipeline([textFileSource(named), textFileSource(withId), textFileSource(big, 50)]);
    expect(r.verdicts.map((v) => v.callId)).toEqual(["call-42", "real-id"]);
    expect(r.verdicts[0]!.input).toContain("format:text");
    expect(r.dlq.map((d) => d.reason)).toEqual(["file_too_large"]);
  });

  it("a directory gives its .jsonl, .ndjson, .json and .txt files in name order, and lists the rest", () => {
    const sub = join(dir, "inbox");
    mkdirSync(sub);
    for (const name of ["b.txt", "a.jsonl", "c.json", "d.ndjson", "notes.md", "e.JSON"]) writeFileSync(join(sub, name), "");
    mkdirSync(join(sub, "nested.json"));
    const { sources, skipped } = inputSources(sub);
    expect(sources.map((s) => s.name)).toEqual(["a.jsonl", "b.txt", "c.json", "d.ndjson", "e.JSON"].map((n) => join(sub, n)));
    expect(skipped).toEqual(["notes.md"]);
    expect(inputSources(join(sub, "a.jsonl")).sources).toHaveLength(1);
  });
});
