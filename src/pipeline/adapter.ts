import { z } from "zod";
import { CATALOG } from "../policies/catalog.ts";
import { CAMPAIGNS, isValidTimeZone, type Campaign } from "../types.ts";

/**
 * The input adapter: maps a call record in another shape onto the documented format, so transcripts from other
 * producers are audited instead of landing in the DLQ.
 *
 * Rule: a record in the documented format is never repaired. For any other shape, the adapter renames foreign keys
 * and fills in what is missing or unusable, and tags every default it fills in.
 * - ingest.ts calls it only for a record that failed strict validation and lacks part of the documented header
 *   (see isDocumentedFormat), so a documented record with a wrong value still goes to the DLQ, as before.
 * - Every default leaves a tag (InputInfo.tags). The tags go on the verdict, and report.json counts them.
 * - What it cannot map (no call id, no turns, an unknown speaker, a turn with no text) is refused with a reason,
 *   and the record goes to the DLQ. It never throws, whatever the input (I8).
 * Turn numbers are kept as given, or taken from the turn's position, so the turn indexes in findings point at the
 * source's own turns.
 */

/** Stands in for a missing or unreadable customer time zone: the home market of the lenders these agents call for. */
export const ASSUMED_TIME_ZONE = "Asia/Kolkata";
/** Placeholders for missing header fields. The auditor knows they are placeholders (InputInfo.unknown). */
export const UNKNOWN_STARTED_AT = "1970-01-01T00:00:00Z";
export const UNKNOWN_CAMPAIGN: Campaign = "collections";
export const UNKNOWN_ENDED_BY = "system";

/** The top-level keys of the documented format. A record with all of them is in that format. */
export const DOCUMENTED_HEADER = ["callId", "startedAt", "customerTimezone", "campaign", "endedBy", "turns"] as const;

/** Length of a synthesized turn: about 150 words a minute. */
const MS_PER_WORD = 400;
const MAX_FIELD = 100;
const MAX_SHOWN = 40;

type Obj = Record<string, unknown>;
type Speaker = "agent" | "customer" | "system";

/** What the adapter did to one record. Absent for records in the documented format. */
export interface InputInfo {
  /** "json" for a record in another shape, "text" for a plain-text transcript. */
  format: "json" | "text";
  /** What was renamed or assumed, in a fixed order. Goes on the verdict as `input`. */
  tags: string[];
  /** Header fields that were missing or unreadable and hold a placeholder: P6 cannot be decided from them. */
  unknown: { startedAt: boolean; campaign: boolean };
  /** customerTimezone was missing or unreadable, so ASSUMED_TIME_ZONE stands in. */
  timeZoneAssumed: boolean;
  /** No readable verify_identity result: whether the customer was verified is not known (P2). */
  verificationUnknown: boolean;
}

export type AdaptResult = { ok: true; record: Obj; info: InputInfo } | { ok: false; detail: string; callId: string | null };

function isObject(v: unknown): v is Obj {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** True for an object with every documented header key, whatever their values: such a record is validated strictly. */
export function isDocumentedFormat(value: unknown): boolean {
  return isObject(value) && DOCUMENTED_HEADER.every((k) => Object.hasOwn(value, k));
}

/** A key name without case or separators, so call_id, callId, CallID and call-id are the same key. */
export function keyOf(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** The names each field may go by, as keyOf() gives them, first choice first. */
export const ALIASES = {
  callId: ["callid", "id", "conversationid", "sessionid"],
  startedAt: ["startedat", "starttime", "callstart", "callstartedat", "start", "timestamp", "datetime", "createdat"],
  customerTimezone: ["customertimezone", "timezone", "customertz", "tz"],
  campaign: ["campaign", "campaigntype", "calltype"],
  endedBy: ["endedby", "hungupby"],
  turns: ["turns", "messages", "utterances", "transcript", "dialogue", "dialog"],
  metadata: ["metadata", "meta"],
  speaker: ["speaker", "role", "from", "sender", "participant"],
  text: ["text", "content", "utterance", "message", "transcript", "body"],
  tStartMs: ["tstartms", "startms", "starttimems"],
  tEndMs: ["tendms", "endms", "endtimems"],
  asrConfidence: ["asrconfidence", "confidence"],
  toolName: ["name", "toolname", "tool", "function"],
  toolResult: ["result", "output", "status", "outcome", "content", "text", "message"],
} as const;

type HeaderField = "callId" | "startedAt" | "customerTimezone" | "campaign" | "endedBy";
const HEADER_FIELDS: readonly HeaderField[] = ["callId", "startedAt", "customerTimezone", "campaign", "endedBy"];
const HEADER_KEYS: ReadonlySet<string> = new Set(HEADER_FIELDS.flatMap((f) => ALIASES[f]));

/** Speaker labels other producers use. A Map, so a label such as "constructor" finds nothing. */
const SPEAKERS: ReadonlyMap<string, Speaker> = new Map([
  ...["agent", "assistant", "bot", "ai", "aiagent", "aiassistant", "voicebot", "voiceagent", "virtualagent", "virtualassistant"].map((l) => [l, "agent"] as const),
  ...["customer", "user", "caller", "human", "client", "borrower"].map((l) => [l, "customer"] as const),
  ...["system", "tool", "function"].map((l) => [l, "system"] as const),
]);

/** A speaker label as compared: lower case, letters only, without a bracketed name ("Agent (Priya)", "Customer 1"). */
function labelOf(v: string): string {
  return v
    .toLowerCase()
    .replace(/\([^)]*\)|\[[^\]]*\]/g, " ")
    .replace(/[^a-z]/g, "");
}

function speakerOf(v: unknown): Speaker | null {
  return typeof v === "string" ? (SPEAKERS.get(labelOf(v)) ?? null) : null;
}

/** The identity-verification guards of the catalog's precedence policies (P2): a tool name and its success result. */
const GUARDS = CATALOG.flatMap((p) => (p.pattern.kind === "precedence" ? [p.pattern.guard] : []));
const SUCCESS = new Set(["success", "succeeded", "successful", "verified", "passed", "pass", "ok", "true", "yes", "matched"]);
const FAILURE = new Set(["failure", "failed", "fail", "false", "no", "rejected", "mismatch", "notverified", "unverified", "denied", "error"]);

const IsoWithOffset = z.iso.datetime({ offset: true });

function show(v: unknown): string {
  const s = typeof v === "string" ? JSON.stringify(v) : typeof v === "object" && v !== null ? (Array.isArray(v) ? "an array" : "an object") : String(v);
  return s.length > MAX_SHOWN ? `${s.slice(0, MAX_SHOWN)}…` : s;
}

/** How refusals name the keys they looked for. Any case or separator matches, so these are examples. */
const LOOKED_FOR = {
  callId: "callId, call_id, id, conversation_id, session_id",
  turns: "turns, messages, utterances, transcript",
  speaker: "speaker, role, from, sender, participant",
  text: "text, content, utterance, message",
} as const;

/** An object's keys by keyOf(), first spelling first. */
function keyIndex(obj: Obj): Map<string, string> {
  const index = new Map<string, string>();
  for (const k of Object.keys(obj)) {
    const n = keyOf(k);
    if (!index.has(n)) index.set(n, k);
  }
  return index;
}

interface Found {
  key: string;
  value: unknown;
}

/** The first alias present with a usable value. null and undefined never count; "" counts only if `emptyOk`. */
function find(obj: Obj, index: Map<string, string>, aliases: readonly string[], emptyOk = false): Found | null {
  for (const alias of aliases) {
    const key = index.get(alias);
    if (key === undefined) continue;
    const value = obj[key];
    if (value === null || value === undefined || (value === "" && !emptyOk)) continue;
    return { key, value };
  }
  return null;
}

interface Scope {
  obj: Obj;
  index: Map<string, string>;
  prefix: string;
}

function scope(obj: Obj, prefix = ""): Scope {
  return { obj, index: keyIndex(obj), prefix };
}

/** The text of a turn: a string, or a list of strings or { text } parts. */
function textOf(v: unknown): string | null {
  if (typeof v === "string") return v;
  if (!Array.isArray(v)) return null;
  const parts: string[] = [];
  for (const p of v) {
    if (typeof p === "string") parts.push(p);
    else if (isObject(p) && typeof p.text === "string") parts.push(p.text);
    else return null;
  }
  return parts.join(" ");
}

function isoOf(v: unknown): { iso: string; epoch: boolean } | null {
  if (typeof v === "string") return IsoWithOffset.safeParse(v).success ? { iso: v, epoch: false } : null;
  if (typeof v !== "number" || !Number.isInteger(v)) return null;
  // Unix time in seconds or in milliseconds (2001–5138), read as UTC.
  const ms = v >= 1e9 && v < 1e11 ? v * 1000 : v >= 1e11 && v < 1e14 ? v : null;
  return ms === null ? null : { iso: new Date(ms).toISOString(), epoch: true };
}

function campaignOf(v: unknown): Campaign | null {
  if (typeof v !== "string") return null;
  const k = keyOf(v);
  return CAMPAIGNS.find((c) => c === k || c === `${k}s`) ?? null;
}

const nonNegative = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** Ordered, distinct tags. */
class Tags {
  private readonly seen = new Set<string>();
  readonly list: string[] = [];
  add(tag: string): void {
    if (this.seen.has(tag)) return;
    this.seen.add(tag);
    this.list.push(tag);
  }
}

function clip(s: string, tags: Tags): string {
  if (s.length <= MAX_FIELD) return s;
  tags.add("system_result:clipped");
  return s.slice(0, MAX_FIELD);
}

/**
 * A system or tool turn. A tool result keeps its name and result; for the identity check, the name is matched without
 * case or separators and the result is read as success or failure. A system message that is not a tool result
 * (e.g. "call connected") is kept as a `system_note` event, so the turns after it keep their numbers.
 */
function systemTurn(t: Obj, index: Map<string, string>, i: unknown, tags: Tags, guards: { seen: number; unreadable: number }): Obj {
  const name = find(t, index, ALIASES.toolName);
  const result = find(t, index, ALIASES.toolResult);
  const nameStr = name && typeof name.value === "string" ? name.value.trim() : "";
  const resultStr = result && ["string", "boolean", "number"].includes(typeof result.value) ? String(result.value).trim() : "";
  if (nameStr !== "" && resultStr !== "") {
    const guard = GUARDS.find((g) => keyOf(g.name) === keyOf(nameStr));
    if (!guard) return { i, speaker: "system", event: "tool_result", name: clip(nameStr, tags), result: clip(resultStr, tags) };
    guards.seen++;
    const k = keyOf(resultStr);
    if (SUCCESS.has(k)) return { i, speaker: "system", event: guard.event, name: guard.name, result: guard.result };
    if (FAILURE.has(k)) return { i, speaker: "system", event: guard.event, name: guard.name, result: "failure" };
    guards.unreadable++;
    return { i, speaker: "system", event: guard.event, name: guard.name, result: clip(resultStr, tags) };
  }
  tags.add("system_note");
  const text = find(t, index, ALIASES.text);
  const note = (text ? textOf(text.value) : null)?.trim() || nameStr || "-";
  return { i, speaker: "system", event: "tool_result", name: "system_note", result: clip(note, tags) };
}

/** A plain-text transcript, split into header fields and turns that adaptRecord() then maps like any other record. */
export interface TextTranscript {
  /** "Key: value" lines before the first turn whose key is a header field ("Call ID: c_1", "Campaign: sales"). */
  header: Obj;
  turns: Obj[];
  /** Lines before the first turn that are not header fields, and lines after a system line. */
  skipped: number;
}

/** An optional "[00:01:23]" or "12:05" time, then a label of up to 40 characters, a colon, and the rest of the line. */
const LINE = /^(?:[[(]?\d{1,2}(?::\d{2}){1,2}(?:\.\d+)?[\])]?\s*)?([^:]{1,40}):(.*)$/;
/** "verify_identity: success", "verify_identity = success", or "verify_identity success" (a name with an underscore). */
const TOOL_LINE = /^([A-Za-z][\w.-]*)\s*[:=]\s*(\S.*)$|^([A-Za-z]+_[\w.-]*)\s+(\S.*)$/;

/**
 * Parses "Agent: …" / "Customer: …" lines (any label the adapter knows: Assistant, Bot, User, Caller, System, …).
 * A line with no known label continues the turn before it. A "System:" line is a tool result when it reads like one.
 */
export function parseTextTranscript(text: string): TextTranscript {
  const header: Obj = Object.create(null) as Obj;
  const turns: Obj[] = [];
  let skipped = 0;
  for (const raw of text.replace(/^﻿/, "").split(/\r?\n/)) {
    const line = raw.trim();
    if (line === "") continue;
    const m = LINE.exec(line);
    if (m) {
      const label = m[1]!.trim();
      const rest = m[2]!.trim();
      const speaker = speakerOf(label);
      if (speaker === "system") {
        const tool = TOOL_LINE.exec(rest);
        turns.push(tool ? { speaker: label, name: tool[1] ?? tool[3], result: tool[2] ?? tool[4] } : { speaker: label, text: rest });
        continue;
      }
      if (speaker) {
        turns.push({ speaker: label, text: rest });
        continue;
      }
      if (turns.length === 0 && HEADER_KEYS.has(keyOf(label)) && !Object.hasOwn(header, label)) {
        header[label] = rest;
        continue;
      }
    }
    const last = turns.at(-1);
    if (last && typeof last.text === "string" && speakerOf(last.speaker) !== "system") last.text = last.text === "" ? line : `${last.text} ${line}`;
    else skipped++;
  }
  return { header, turns, skipped };
}

function refuse(detail: string, callId: string | null): AdaptResult {
  return { ok: false, detail, callId };
}

/** Maps one record onto the documented format. See the module comment for the rules. Never throws. */
export function adaptRecord(value: unknown): AdaptResult {
  try {
    return adapt(value);
  } catch (err) {
    return refuse(`adapter error: ${err instanceof Error ? err.message : String(err)}`, null);
  }
}

function adapt(value: unknown): AdaptResult {
  if (!isObject(value)) return refuse(`expected an object, got ${show(value)}`, null);
  const top = scope(value);
  const metaFound = find(value, top.index, ALIASES.metadata);
  const meta = metaFound && isObject(metaFound.value) ? scope(metaFound.value, `${metaFound.key}.`) : null;

  const mapped = new Tags();
  const labels = new Tags();
  const notes = new Tags();
  const defaults = new Tags();
  const rename = (field: string, found: Found, prefix = "") => {
    const from = `${prefix}${found.key}`;
    if (from !== field) mapped.add(`mapped:${field}=${from.length > MAX_SHOWN ? from.slice(0, MAX_SHOWN) : from}`);
  };

  // Turns first: a text transcript can carry header lines of its own.
  const turnsFound = find(value, top.index, ALIASES.turns);
  let rawTurns: unknown[];
  let format: InputInfo["format"] = "json";
  const scopes: Scope[] = [top];
  if (turnsFound === null) {
    rawTurns = [];
  } else {
    const v = turnsFound.value;
    const lines = typeof v === "string" ? v : Array.isArray(v) && v.length > 0 && v.every((x) => typeof x === "string") ? v.join("\n") : null;
    if (lines !== null) {
      const parsed = parseTextTranscript(lines);
      rawTurns = parsed.turns;
      format = "text";
      scopes.push(scope(parsed.header));
      if (parsed.skipped > 0) notes.add("text:lines_skipped");
    } else if (Array.isArray(v)) {
      rawTurns = v;
    } else {
      rawTurns = [];
    }
  }
  if (meta) scopes.push(meta);
  const lookup = (field: HeaderField): (Found & { prefix: string }) | null => {
    for (const s of scopes) {
      const found = find(s.obj, s.index, ALIASES[field]);
      if (found) return { ...found, prefix: s.prefix };
    }
    return null;
  };

  const idFound = lookup("callId");
  if (!idFound) return refuse(`no call id (looked for ${LOOKED_FOR.callId})`, null);
  const id = idFound.value;
  const callId = typeof id === "string" ? id : typeof id === "number" && Number.isFinite(id) ? String(id) : null;
  if (callId === null) return refuse(`call id: expected a string or a number, got ${show(id)}`, null);
  rename("callId", idFound, idFound.prefix);
  const named = callId.slice(0, 128);

  if (turnsFound === null) return refuse(`no turns (looked for ${LOOKED_FOR.turns})`, named);
  if (!Array.isArray(turnsFound.value) && format !== "text") return refuse(`${turnsFound.key}: expected a list of turns or a text transcript, got ${show(turnsFound.value)}`, named);
  if (rawTurns.length === 0) return refuse(format === "text" ? `${turnsFound.key}: no lines like "Agent: …" or "Customer: …"` : `${turnsFound.key}: no turns`, named);
  rename("turns", turnsFound);

  const turns: Obj[] = [];
  const speech: Array<{ turn: Obj; start: unknown; end: unknown; words: number }> = [];
  const guards = { seen: 0, unreadable: 0 };
  for (let k = 0; k < rawTurns.length; k++) {
    const t = rawTurns[k];
    if (!isObject(t)) return refuse(`turns.${k}: expected an object, got ${show(t)}`, named);
    const index = keyIndex(t);
    const sp = find(t, index, ALIASES.speaker);
    if (!sp) return refuse(`turns.${k}: no speaker (looked for ${LOOKED_FOR.speaker})`, named);
    const speaker = speakerOf(sp.value);
    if (!speaker) return refuse(`turns.${k}: unknown speaker ${show(sp.value)}`, named);
    rename("speaker", sp);
    const label = labelOf(sp.value as string);
    if (label !== speaker) labels.add(`speaker:${label}=${speaker}`);
    // A turn number given under the documented key is kept (strict validation checks it); otherwise it is the position.
    const given = Object.hasOwn(t, "i") ? t.i : undefined;
    const i = given === undefined || given === null ? k : given;
    if (i === k && given !== k) notes.add("i:assigned");

    if (speaker === "system") {
      turns.push(systemTurn(t, index, i, notes, guards));
      continue;
    }
    const tx = find(t, index, ALIASES.text, true);
    const text = tx ? textOf(tx.value) : null;
    if (tx === null || text === null) return refuse(`turns.${k}: no text (looked for ${LOOKED_FOR.text})`, named);
    rename("text", tx);
    const turn: Obj = { i, speaker, text };
    const conf = find(t, index, ALIASES.asrConfidence);
    if (conf) {
      if (typeof conf.value === "number" && conf.value >= 0 && conf.value <= 1) turn.asrConfidence = conf.value;
      else notes.add("asrConfidence:dropped");
    }
    const start = find(t, index, ALIASES.tStartMs);
    const end = find(t, index, ALIASES.tEndMs);
    if (start) rename("tStartMs", start);
    if (end) rename("tEndMs", end);
    speech.push({ turn, start: start?.value, end: end?.value, words: text.split(/\s+/).filter(Boolean).length });
    turns.push(turn);
  }

  // Timings: kept when every speech turn has them in order, otherwise all synthesized from word counts. No policy reads them.
  let last = 0;
  const usable = speech.every(({ start, end }) => {
    const ok = nonNegative(start) && nonNegative(end) && end >= start && start >= last;
    if (ok) last = start;
    return ok;
  });
  let cursor = 0;
  for (const s of speech) {
    if (usable) {
      s.turn.tStartMs = Math.round(s.start as number);
      s.turn.tEndMs = Math.max(Math.round(s.end as number), s.turn.tStartMs as number);
    } else {
      s.turn.tStartMs = cursor;
      cursor += Math.max(1, s.words) * MS_PER_WORD;
      s.turn.tEndMs = cursor;
    }
  }
  if (!usable) notes.add("timings:synthesized");

  // Header fields: whatever is missing or unreadable is filled with a placeholder and tagged.
  let startedAt = UNKNOWN_STARTED_AT;
  const started = lookup("startedAt");
  const iso = started ? isoOf(started.value) : null;
  if (started && iso) {
    startedAt = iso.iso;
    rename("startedAt", started, started.prefix);
    if (iso.epoch) defaults.add("startedAt:from_epoch");
  } else defaults.add(started ? "startedAt:unreadable" : "startedAt:missing");

  let customerTimezone = ASSUMED_TIME_ZONE;
  const tz = lookup("customerTimezone");
  const timeZoneAssumed = !(tz && typeof tz.value === "string" && isValidTimeZone(tz.value));
  if (!timeZoneAssumed) {
    customerTimezone = tz!.value as string;
    rename("customerTimezone", tz!, tz!.prefix);
  } else defaults.add(`customerTimezone:assumed:${ASSUMED_TIME_ZONE}`);

  let campaign = UNKNOWN_CAMPAIGN;
  const camp = lookup("campaign");
  const campaignKnown = camp ? campaignOf(camp.value) : null;
  if (camp && campaignKnown) {
    campaign = campaignKnown;
    rename("campaign", camp, camp.prefix);
  } else defaults.add(camp ? "campaign:unrecognized" : "campaign:missing");

  let endedBy: string = UNKNOWN_ENDED_BY;
  const ended = lookup("endedBy");
  const endedKnown = ended ? speakerOf(ended.value) : null;
  if (ended && endedKnown) {
    endedBy = endedKnown;
    rename("endedBy", ended, ended.prefix);
  } else defaults.add(ended ? "endedBy:unrecognized" : "endedBy:missing");

  const verificationUnknown = guards.seen === 0 || guards.unreadable > 0;
  if (verificationUnknown) defaults.add("verification:unknown");

  const record: Obj = { callId, startedAt, customerTimezone, campaign, endedBy, turns };
  const info: InputInfo = {
    format,
    tags: [`format:${format}`, ...mapped.list, ...labels.list, ...notes.list, ...defaults.list],
    unknown: { startedAt: !(started && iso), campaign: campaignKnown === null },
    timeZoneAssumed,
    verificationUnknown,
  };
  return { ok: true, record, info };
}
