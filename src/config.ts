import type { RateLimits } from "./tiers/rateLimiter.ts";

/**
 * Runtime configuration from environment variables. Only the LLM tier is configurable: everything else is
 * deterministic and has no settings. With no GROQ_API_KEY the LLM tier is off, and ambiguous turns go to review.
 * The key is read here and handed to the client; it is never printed, logged or written to a report.
 */

export interface LlmConfig {
  apiKey: string;
  model: string;
  /** OpenAI-compatible API root, e.g. https://api.groq.com/openai/v1. */
  baseUrl: string;
  timeoutMs: number;
  /** Retries after a 429, a 5xx, a timeout or a network error. */
  maxRetries: number;
  maxCompletionTokens: number;
  /** Most tier-2 requests for one call; ambiguous turns past it go to review. */
  maxEscalationsPerCall: number;
  limits: RateLimits;
}

/**
 * Defaults sit below the Groq free plan's published limits for openai/gpt-oss-20b (30 requests/min,
 * 8,000 tokens/min, 1,000 requests/day), so a run never trips the server's own limiter.
 */
export const LLM_DEFAULTS = {
  model: "openai/gpt-oss-20b",
  baseUrl: "https://api.groq.com/openai/v1",
  timeoutMs: 20_000,
  maxRetries: 2,
  maxCompletionTokens: 400,
  maxEscalationsPerCall: 4,
  rpm: 25,
  tpm: 7_000,
  dailyRequests: 150,
  maxWaitMs: 30_000,
  breakerThreshold: 5,
} as const;

type Env = Readonly<Record<string, string | undefined>>;

function intVar(env: Env, name: string, fallback: number, min: number, max: number): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < min || value > max) throw new Error(`${name} must be an integer from ${min} to ${max}, got "${raw}"`);
  return value;
}

/** The LLM tier's settings, or null when GROQ_API_KEY is not set (the tier is off). Throws on a malformed setting. */
export function llmConfigFromEnv(env: Env = process.env): LlmConfig | null {
  const apiKey = env.GROQ_API_KEY?.trim();
  if (!apiKey) return null;
  const baseUrl = (env.GROQ_BASE_URL?.trim() || LLM_DEFAULTS.baseUrl).replace(/\/+$/, "");
  if (!/^https?:\/\//.test(baseUrl)) throw new Error(`GROQ_BASE_URL must start with http:// or https://, got "${baseUrl}"`);
  return {
    apiKey,
    model: env.GROQ_MODEL?.trim() || LLM_DEFAULTS.model,
    baseUrl,
    timeoutMs: intVar(env, "LLM_TIMEOUT_MS", LLM_DEFAULTS.timeoutMs, 100, 300_000),
    maxRetries: intVar(env, "LLM_MAX_RETRIES", LLM_DEFAULTS.maxRetries, 0, 10),
    maxCompletionTokens: intVar(env, "LLM_MAX_COMPLETION_TOKENS", LLM_DEFAULTS.maxCompletionTokens, 16, 8_192),
    maxEscalationsPerCall: intVar(env, "LLM_MAX_ESCALATIONS_PER_CALL", LLM_DEFAULTS.maxEscalationsPerCall, 0, 100),
    limits: {
      rpm: intVar(env, "LLM_RPM", LLM_DEFAULTS.rpm, 1, 10_000),
      tpm: intVar(env, "LLM_TPM", LLM_DEFAULTS.tpm, 100, 10_000_000),
      dailyRequests: intVar(env, "LLM_DAILY_BUDGET", LLM_DEFAULTS.dailyRequests, 1, 1_000_000),
      maxWaitMs: intVar(env, "LLM_MAX_WAIT_MS", LLM_DEFAULTS.maxWaitMs, 0, 3_600_000),
      breakerThreshold: intVar(env, "LLM_BREAKER_FAILURES", LLM_DEFAULTS.breakerThreshold, 1, 1_000),
    },
  };
}

/** A one-line description of the LLM tier for logs and reports. Never includes the key. */
export function describeLlm(config: LlmConfig | null): string {
  if (!config) return "off (no GROQ_API_KEY): ambiguous turns go to human review";
  const l = config.limits;
  return `${config.model} via ${new URL(config.baseUrl).host} (≤ ${l.rpm} req/min, ≤ ${l.tpm} tokens/min, ≤ ${l.dailyRequests} req/day)`;
}
