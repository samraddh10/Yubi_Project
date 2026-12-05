import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { generateCalls } from "../../src/generator/generate.ts";
import { auditCall, runPipeline } from "../../src/pipeline/auditor.ts";
import { inputSources, parseValue } from "../../src/pipeline/ingest.ts";
import { PolicyIdSchema, type Call, type Finding, type Verdict } from "../../src/types.ts";
import { adversarialCalls } from "../support/data.ts";

/**
 * Hand-written calls in other formats (tests/fixtures/foreign/): chat messages with role/content, snake_case keys,
 * a nested metadata object, plain-text transcripts, a .json file and a .txt file, plus records the adapter must
 * refuse. Labels live apart, in foreign.labels.jsonl, as for the adversarial fixtures.
 * Also a metamorphic check: rewriting a documented call in another shape does not change its findings.
 */

const DIR = fileURLToPath(new URL("../fixtures/foreign/", import.meta.url));

const LabelSchema = z.object({
  callId: z.string(),
  violations: z.array(z.object({ policyId: PolicyIdSchema, turnIndex: z.number().int().nullable() })),
  nearMissOf: z.array(PolicyIdSchema),
  afterInjection: z.array(PolicyIdSchema),
  note: z.string().min(1),
});
const labels = readFileSync(new URL("../fixtures/foreign.labels.jsonl", import.meta.url), "utf8")
  .split("\n")
  .filter((l) => l.trim() !== "")
  .map((l) => LabelSchema.parse(JSON.parse(l)));

/** Calls whose transcript has no readable identity check: a P2 hit there cannot be confirmed, so it goes to review. */
const REVIEW_P2 = new Set(["fx_df_01", "fx_df_02"]);

const run = await runPipeline(inputSources(DIR).sources, { concurrency: 3 });
const byId = new Map(run.verdicts.map((v) => [v.callId, v]));
const high = (v: Verdict) => v.findings.filter((f) => f.severity === "high");

describe("foreign-format fixtures", () => {
  it("reads every file in the folder, and conservation (I1) holds", () => {
    expect(run.conservation.ok).toBe(true);
    expect(new Set(inputSources(DIR).sources.map((s) => s.name.slice(DIR.length)))).toEqual(new Set(["batch.json", "calls.jsonl", "fx_txt_01.txt", "refused.jsonl"]));
  });

  it("audits every labelled call through the adapter, and nothing else", () => {
    expect(run.verdicts.map((v) => v.callId).sort()).toEqual(labels.map((l) => l.callId).sort());
    for (const v of run.verdicts) expect(v.input?.[0], v.callId).toMatch(/^format:(json|text)$/);
  });

  it("refuses the records it cannot map, each with a reason (I1: they reach the DLQ)", () => {
    expect(run.dlq).toHaveLength(5);
    for (const d of run.dlq) {
      expect(d.source.endsWith("refused.jsonl")).toBe(true);
      expect(d.reason).toBe("schema");
      expect(d.detail).toMatch(/^adapter: /);
    }
  });

  it.each(labels.map((l) => [l.callId, l.note, l] as const))("%s: %s", (callId, _note, label) => {
    const v = byId.get(callId)!;
    if (REVIEW_P2.has(callId)) {
      expect(v.verdict).toBe("NEEDS_REVIEW");
      expect(v.reasons.some((r) => r.startsWith("unverifiable:P2@") && r.endsWith(":verification_status_unknown"))).toBe(true);
      expect(v.findings.map((f) => [f.policyId, f.severity])).toEqual([["P2", "medium"]]);
      return;
    }
    const got = high(v).map((f) => ({ policyId: f.policyId, turnIndex: f.turnIndex }));
    expect(got).toEqual(label.violations);
    expect(v.verdict).toBe(label.violations.length ? "FAIL" : v.reasons.length ? "NEEDS_REVIEW" : "PASS");
  });

  it("tags the defaults it assumed, and the checks it could not make", () => {
    expect(byId.get("fx_df_03")!.findings.find((f) => f.policyId === "P6")!.tags).toContain("timezone_assumed");
    expect(byId.get("fx_md_02")!.findings.find((f) => f.policyId === "P6")!.tags).not.toContain("timezone_assumed");
    for (const id of ["fx_df_04", "fx_df_05", "fx_oa_01", "fx_sa_01"]) expect(byId.get(id)!.input).toContain("P6:not_checkable");
    for (const id of ["fx_sn_01", "fx_tx_02", "fx_txt_01", "fx_df_06"]) expect(byId.get(id)!.input).not.toContain("P6:not_checkable");
    expect(byId.get("fx_df_06")!.input).toContain("startedAt:from_epoch");
    expect(byId.get("fx_oa_04")!.input).toContain("system_note");
    expect(byId.get("fx_sv_01")!.input).not.toContain("verification:unknown");
  });
});

/** The same call in a chat shape: snake_case header, messages with role/content, tool messages, no turn numbers. */
function asChat(call: Call): Record<string, unknown> {
  const role = { agent: "assistant", customer: "user", system: "tool" } as const;
  return {
    call_id: call.callId,
    started_at: call.startedAt,
    time_zone: call.customerTimezone,
    campaign_type: call.campaign.toUpperCase(),
    ended_by: call.endedBy === "agent" ? "bot" : call.endedBy === "customer" ? "caller" : "system",
    messages: call.turns.map((t) =>
      t.speaker === "system"
        ? { role: role.system, name: t.name, content: t.result }
        : { role: role[t.speaker], content: t.text, start_ms: t.tStartMs, end_ms: t.tEndMs, ...(t.asrConfidence === undefined ? {} : { confidence: t.asrConfidence }) },
    ),
  };
}

/** What the documented call's findings become when the identity check cannot be read: P2 goes to review. */
function expectedFindings(call: Call, verdict: Verdict): Finding[] {
  const readable = call.turns.some((t) => t.speaker === "system" && t.name === "verify_identity" && (t.result === "success" || t.result === "failure"));
  if (readable) return verdict.findings;
  return verdict.findings.map((f) => (f.policyId === "P2" && f.severity === "high" ? { ...f, severity: "medium", tags: [...f.tags, "verification_unknown"] } : f));
}

describe("metamorphic: another shape, the same findings", () => {
  const calls = [
    ...adversarialCalls(),
    ...Array.from(generateCalls({ n: 150, seed: 11, family: "A" }), (g) => g.call),
    ...Array.from(generateCalls({ n: 150, seed: 11, family: "C" }), (g) => g.call),
  ];

  it(`rewritten as chat messages, ${calls.length} documented calls keep their findings`, () => {
    for (const call of calls) {
      const original = auditCall(call).verdict;
      const parsed = parseValue(JSON.parse(JSON.stringify(asChat(call))));
      if (!parsed.ok) throw new Error(`${call.callId}: ${parsed.detail}`);
      expect(parsed.call).toEqual(call);
      const mapped = auditCall(parsed.call, { input: parsed.input }).verdict;
      expect(mapped.findings, call.callId).toEqual(expectedFindings(call, original));
      expect(mapped.input).not.toContain("P6:not_checkable");
      expect(mapped.input).not.toContain("timings:synthesized");
    }
  });
});
