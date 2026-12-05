import { parentPort } from "node:worker_threads";
import type { Call } from "../types.ts";
import type { InputInfo } from "./adapter.ts";
import { auditCall, type AuditOutcome } from "./auditor.ts";

/**
 * One audit thread (see threadPool.ts). It audits each call it is sent, exactly as the in-process path does
 * (auditCall, tier 2 off), and posts the outcome back. It keeps no state between calls, so which thread audits
 * a call cannot change its verdict.
 */

export interface AuditRequest {
  id: number;
  call: Call;
  input?: InputInfo;
}

export type AuditReply = { id: number; ok: true; outcome: AuditOutcome } | { id: number; ok: false; error: string };

export function handle(req: AuditRequest): AuditReply {
  try {
    return { id: req.id, ok: true, outcome: auditCall(req.call, { input: req.input }) };
  } catch (err) {
    return { id: req.id, ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

if (parentPort) {
  const port = parentPort;
  port.on("message", (req: AuditRequest) => port.postMessage(handle(req)));
}
