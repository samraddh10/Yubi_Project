import { parentPort } from "node:worker_threads";
import { auditCall } from "../../src/pipeline/auditor.ts";
import type { AuditReply, AuditRequest } from "../../src/pipeline/auditWorker.ts";

/**
 * A stand-in audit thread for the pool's failure tests. A call whose id starts with "crash" kills the thread;
 * one that starts with "boom" gets an error reply, as when the auditor throws. Every other call is audited.
 */
if (parentPort) {
  const port = parentPort;
  port.on("message", (req: AuditRequest) => {
    if (req.call.callId.startsWith("crash")) process.exit(3);
    const reply: AuditReply = req.call.callId.startsWith("boom")
      ? { id: req.id, ok: false, error: "boom" }
      : { id: req.id, ok: true, outcome: auditCall(req.call, { input: req.input }) };
    port.postMessage(reply);
  });
}
