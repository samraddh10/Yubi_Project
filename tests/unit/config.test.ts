import { describe, expect, it } from "vitest";
import { LLM_DEFAULTS, describeLlm, llmConfigFromEnv } from "../../src/config.ts";

const KEY = "gsk_unit_test_key_456";

describe("LLM configuration", () => {
  it("is off without a key, including a blank one", () => {
    expect(llmConfigFromEnv({})).toBeNull();
    expect(llmConfigFromEnv({ GROQ_API_KEY: "   " })).toBeNull();
    expect(describeLlm(null)).toMatch(/^off/);
  });

  it("uses limits below the free plan's by default", () => {
    const c = llmConfigFromEnv({ GROQ_API_KEY: KEY })!;
    expect(c.model).toBe(LLM_DEFAULTS.model);
    expect(c.baseUrl).toBe("https://api.groq.com/openai/v1");
    expect(c.limits.rpm).toBeLessThan(30);
    expect(c.limits.tpm).toBeLessThan(8_000);
    expect(c.limits.dailyRequests).toBeLessThan(1_000);
  });

  it("reads every setting from the environment", () => {
    const c = llmConfigFromEnv({
      GROQ_API_KEY: KEY,
      GROQ_MODEL: "llama-3.1-8b-instant",
      GROQ_BASE_URL: "http://127.0.0.1:9999/v1/",
      LLM_RPM: "5",
      LLM_TPM: "2000",
      LLM_DAILY_BUDGET: "10",
      LLM_MAX_WAIT_MS: "0",
      LLM_TIMEOUT_MS: "500",
      LLM_MAX_RETRIES: "0",
      LLM_BREAKER_FAILURES: "2",
      LLM_MAX_ESCALATIONS_PER_CALL: "1",
      LLM_MAX_COMPLETION_TOKENS: "64",
    })!;
    expect(c).toMatchObject({
      model: "llama-3.1-8b-instant",
      baseUrl: "http://127.0.0.1:9999/v1",
      timeoutMs: 500,
      maxRetries: 0,
      maxCompletionTokens: 64,
      maxEscalationsPerCall: 1,
      limits: { rpm: 5, tpm: 2000, dailyRequests: 10, maxWaitMs: 0, breakerThreshold: 2 },
    });
  });

  it("rejects malformed settings instead of guessing", () => {
    expect(() => llmConfigFromEnv({ GROQ_API_KEY: KEY, LLM_RPM: "fast" })).toThrow(/LLM_RPM/);
    expect(() => llmConfigFromEnv({ GROQ_API_KEY: KEY, LLM_TPM: "0" })).toThrow(/LLM_TPM/);
    expect(() => llmConfigFromEnv({ GROQ_API_KEY: KEY, LLM_DAILY_BUDGET: "1.5" })).toThrow(/LLM_DAILY_BUDGET/);
    expect(() => llmConfigFromEnv({ GROQ_API_KEY: KEY, GROQ_BASE_URL: "ftp://x" })).toThrow(/GROQ_BASE_URL/);
  });

  it("never shows the key, in a description or an error", () => {
    expect(describeLlm(llmConfigFromEnv({ GROQ_API_KEY: KEY }))).not.toContain(KEY);
    try {
      llmConfigFromEnv({ GROQ_API_KEY: KEY, LLM_RPM: "x" });
    } catch (err) {
      expect(String(err)).not.toContain(KEY);
    }
  });
});
