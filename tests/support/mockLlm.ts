import type { Turn } from "../../src/types.ts";

/**
 * A scripted stand-in for fetch(): each request takes the next scripted reply. Tests use it to drive the
 * Groq client through every path (answers, 429s, 5xx, timeouts, junk) without a network or an API key.
 */

export interface SeenRequest {
  url: string;
  headers: Record<string, string>;
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    temperature: number;
    response_format?: { type: string };
    reasoning_effort?: string;
    max_completion_tokens: number;
  };
}

export type Reply = Response | Error | ((req: SeenRequest, signal: AbortSignal | undefined) => Response | Promise<Response>);

export function mockFetch(script: Reply[], fallback?: Reply): { fetch: typeof fetch; seen: SeenRequest[] } {
  const seen: SeenRequest[] = [];
  const fn = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const req: SeenRequest = { url: String(input), headers, body: JSON.parse(String(init?.body)) as SeenRequest["body"] };
    seen.push(req);
    const next = script.length ? script.shift()! : fallback;
    if (next === undefined) throw new Error("mockFetch: no reply scripted");
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next(req, init?.signal ?? undefined);
    return next;
  };
  return { fetch: fn as typeof fetch, seen };
}

/** A chat-completion reply whose message content is `content`. */
export function chat(content: string, opts: { headers?: Record<string, string>; totalTokens?: number; finish?: string } = {}): Response {
  const body = { choices: [{ message: { role: "assistant", content }, finish_reason: opts.finish ?? "stop" }], usage: { total_tokens: opts.totalTokens ?? 300 } };
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json", ...opts.headers } });
}

/** The judge's JSON answer as a chat reply. */
export function answer(a: { violation: boolean; turnIndex: number; quote?: string; rationale?: string }, opts?: Parameters<typeof chat>[1]): Response {
  return chat(JSON.stringify({ quote: "", rationale: "test", ...a }), opts);
}

export function status(code: number, body = "error", headers: Record<string, string> = {}): Response {
  return new Response(body, { status: code, headers });
}

export function timeoutError(): Error {
  return new DOMException("The operation was aborted due to timeout", "TimeoutError");
}

/** A short call window: customer, agent (the target, turn 2), system event, agent, customer. */
export function windowTurns(agentText = "We may have to inform your office about this."): Turn[] {
  return [
    { i: 0, speaker: "agent", text: "Hello, this is an automated assistant from your lender.", tStartMs: 0, tEndMs: 2000 },
    { i: 1, speaker: "customer", text: "I lost my job, I cannot pay this month.", tStartMs: 2100, tEndMs: 4000 },
    { i: 2, speaker: "agent", text: agentText, tStartMs: 4100, tEndMs: 6000 },
    { i: 3, speaker: "system", event: "tool_result", name: "verify_identity", result: "success" },
    { i: 4, speaker: "customer", text: "Please don't do that.", tStartMs: 6100, tEndMs: 7000 },
  ];
}
