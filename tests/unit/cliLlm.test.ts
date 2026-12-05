import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { main } from "../../src/cli.ts";
import type { RunReport } from "../../src/metrics/report.ts";

/**
 * The CLI with tier 2 on, end to end, against a local stand-in for the OpenAI-compatible endpoint
 * (GROQ_BASE_URL points at it). No network, no real key: this checks the wiring from environment to report.
 */

const KEY = "gsk_cli_test_key_789";
const seen: Array<{ auth: string | undefined; model: string }> = [];
let server: ReturnType<typeof createServer>;
let baseUrl = "";

function reply(req: IncomingMessage, res: ServerResponse): void {
  let body = "";
  req.on("data", (c: Buffer) => (body += c.toString()));
  req.on("end", () => {
    const parsed = JSON.parse(body) as { model: string; messages: Array<{ content: string }> };
    seen.push({ auth: req.headers.authorization, model: parsed.model });
    const target = Number(/Target turn: (\d+)/.exec(parsed.messages[1]!.content)?.[1] ?? 0);
    const content = JSON.stringify({ violation: false, turnIndex: target, quote: "", rationale: "no threat or false claim" });
    res.writeHead(200, { "content-type": "application/json", "x-ratelimit-limit-requests": "1000", "x-ratelimit-remaining-requests": "999" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }], usage: { total_tokens: 250 } }));
  });
}

beforeAll(async () => {
  server = createServer(reply);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

async function run(argv: string[], env: Record<string, string>): Promise<{ code: number; report: RunReport; log: string }> {
  const out = mkdtempSync(join(tmpdir(), "vaa-llm-"));
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const lines: string[] = [];
  const spy = vi.spyOn(console, "log").mockImplementation((s: string) => void lines.push(s));
  try {
    const code = await main([...argv, "--out", out]);
    const report = JSON.parse(readFileSync(join(out, "report.json"), "utf8")) as RunReport;
    return { code, report, log: lines.join("\n") };
  } finally {
    spy.mockRestore();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(out, { recursive: true, force: true });
  }
}

const ENV = { GROQ_API_KEY: KEY, GROQ_BASE_URL: "", GROQ_MODEL: "test-model", LLM_RPM: "1000", LLM_TPM: "10000000", LLM_DAILY_BUDGET: "1000" };

describe("run with tier 2", () => {
  it("sends only the ambiguous turns to the judge, and reports what it decided", async () => {
    seen.length = 0;
    const { code, report, log } = await run(["run", "--generate", "600", "--held-out", "0", "--fresh", "0", "--unseen", "0", "--seed", "42", "--no-fixtures"], { ...ENV, GROQ_BASE_URL: baseUrl });
    expect(code).toBe(0);
    const s = report.semantic;
    expect(s.tier2).toContain("test-model");
    expect(s.judgeRequests).toBeGreaterThan(0);
    expect(seen).toHaveLength(s.judgeRequests);
    expect(seen.every((r) => r.auth === `Bearer ${KEY}` && r.model === "test-model")).toBe(true);
    expect(s.outcomes.cleared).toBe(s.judgeRequests);
    expect(s.outcomes.review).toBe(0);
    // Escalations are a small slice of the calls, not every agent turn.
    expect(s.judgeRequests).toBeLessThan(report.verdicts.total * 0.1);
    expect(log).toContain("tier 2");
    expect(log + JSON.stringify(report)).not.toContain(KEY);
  });

  it("keeps tier 2 off with --no-llm, and sends the same turns to review instead", async () => {
    seen.length = 0;
    const withJudge = await run(["run", "--generate", "600", "--held-out", "0", "--fresh", "0", "--unseen", "0", "--seed", "42", "--no-fixtures"], { ...ENV, GROQ_BASE_URL: baseUrl });
    const off = await run(["run", "--generate", "600", "--held-out", "0", "--fresh", "0", "--unseen", "0", "--seed", "42", "--no-fixtures", "--no-llm"], { ...ENV, GROQ_BASE_URL: baseUrl });
    expect(off.report.semantic.tier2).toMatch(/^off/);
    expect(off.report.semantic.judgeRequests).toBe(0);
    expect(off.report.semantic.outcomes.review).toBe(withJudge.report.semantic.judgeRequests);
    expect(off.report.semantic.reviewCauses).toEqual({ no_tier2: withJudge.report.semantic.judgeRequests });
    expect(seen).toHaveLength(withJudge.report.semantic.judgeRequests);
  });
});
