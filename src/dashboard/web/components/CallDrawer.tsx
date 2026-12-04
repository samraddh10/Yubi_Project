import { Bot, ChevronRight, Server, User, X, Zap } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { fetchCall, type CallDetail, type Finding, type PolicyInfo } from "../api.ts";
import { clock } from "../lib/format.ts";
import { segments, type Severity } from "../lib/highlight.ts";
import { cx, IconButton, PolicyChip, VerdictBadge } from "./ui.tsx";

const MARK: Record<Severity, string> = {
  high: "bg-bad/22 ring-bad/50",
  medium: "bg-warn/22 ring-warn/50",
  low: "bg-warn/15 ring-warn/40",
};

function severityLabel(f: Finding): { label: string; tone: "fail" | "review" } {
  return f.severity === "high" ? { label: "Fail", tone: "fail" } : { label: f.severity === "medium" ? "Review" : "Review (low)", tone: "review" };
}

function Meta({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div>
      <dt className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</dt>
      <dd className="mt-0.5 truncate text-sm">{children}</dd>
    </div>
  );
}

function Transcript({ detail, focusTurn }: { detail: CallDetail; focusTurn: number | null }) {
  const byTurn = new Map<number, Finding[]>();
  for (const f of detail.verdict.findings) if (f.turnIndex !== null) byTurn.set(f.turnIndex, [...(byTurn.get(f.turnIndex) ?? []), f]);

  return (
    <ol className="space-y-2.5">
      {detail.call.turns.map((turn) => {
        if (turn.speaker === "system") {
          return (
            <li key={turn.i} id={`turn-${turn.i}`} className="flex items-center gap-2 py-1 text-xs text-faint">
              <span className="h-px flex-1 bg-line" />
              <Server className="size-3.5" aria-hidden />
              <span className="font-mono">
                {turn.name} → {turn.result}
              </span>
              <span className="h-px flex-1 bg-line" />
            </li>
          );
        }
        const findings = byTurn.get(turn.i) ?? [];
        const agent = turn.speaker === "agent";
        const worst = findings.some((f) => f.severity === "high") ? "high" : findings.length ? "medium" : null;
        return (
          <li key={turn.i} id={`turn-${turn.i}`} className={cx("flex", agent ? "justify-start" : "justify-end")}>
            <div
              className={cx(
                "max-w-[88%] rounded-xl border px-3 py-2 transition-shadow duration-300",
                agent ? "rounded-tl-sm border-line bg-raised" : "rounded-tr-sm border-line bg-panel",
                worst === "high" && "border-bad/50",
                worst === "medium" && "border-warn/50",
                focusTurn === turn.i && "ring-2 ring-accent/60",
              )}
            >
              <div className="mb-1 flex items-center gap-1.5 text-[11px] text-faint">
                {agent ? <Bot className="size-3.5" aria-hidden /> : <User className="size-3.5" aria-hidden />}
                <span className="font-medium">{agent ? "Agent" : "Customer"}</span>
                <span>· turn {turn.i}</span>
                <span className="tabular-nums">· {clock(turn.tStartMs)}</span>
                {turn.asrConfidence !== undefined && <span className="tabular-nums">· ASR {turn.asrConfidence.toFixed(2)}</span>}
              </div>
              <p className="text-sm leading-relaxed whitespace-pre-wrap">
                {segments(
                  turn.text,
                  findings.map((f) => ({ quote: f.quote, severity: f.severity, policyId: f.policyId })),
                ).map((seg, k) =>
                  seg.mark ? (
                    <mark key={k} title={seg.mark.policyIds.join(", ")} className={cx("rounded-[3px] px-0.5 text-ink ring-1 ring-inset", MARK[seg.mark.severity])}>
                      {seg.text}
                    </mark>
                  ) : (
                    <span key={k}>{seg.text}</span>
                  ),
                )}
              </p>
              {findings.length > 0 && (
                <div className="mt-1.5 flex flex-wrap gap-1">
                  {findings.map((f, k) => (
                    <span
                      key={k}
                      className={cx(
                        "inline-flex items-center gap-1 rounded px-1.5 py-px text-[11px] font-medium ring-1 ring-inset",
                        f.severity === "high" ? "ring-bad/45" : "ring-warn/50",
                      )}
                    >
                      <span className="font-mono">{f.policyId}</span>
                      <span className={f.severity === "high" ? "text-bad" : "text-warn"}>{f.severity === "high" ? "fail" : "review"}</span>
                      <span className="text-faint">· tier {f.tier}</span>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </li>
        );
      })}
    </ol>
  );
}

/** A slide-over with one call: metadata, findings (click to jump to the turn), review reasons and the transcript. */
export function CallDrawer({ callId, policies, onClose }: { callId: string; policies: PolicyInfo[]; onClose: () => void }) {
  const [detail, setDetail] = useState<CallDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [focusTurn, setFocusTurn] = useState<number | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const titles = new Map(policies.map((p) => [p.id, p.title]));

  useEffect(() => {
    const ctrl = new AbortController();
    setDetail(null);
    setError(null);
    setFocusTurn(null);
    fetchCall(callId, ctrl.signal).then(setDetail, (e: unknown) => {
      if (!ctrl.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    });
    return () => ctrl.abort();
  }, [callId]);

  useEffect(() => {
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const jump = (turn: number) => {
    setFocusTurn(turn);
    document.getElementById(`turn-${turn}`)?.scrollIntoView({ behavior: "smooth", block: "center" });
  };

  const v = detail?.verdict;
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <div className="absolute inset-0 bg-black/45 backdrop-blur-[1px]" onClick={onClose} aria-hidden />
      <aside role="dialog" aria-modal="true" aria-labelledby="drawer-title" className="relative flex h-full w-full max-w-2xl flex-col border-l border-line bg-panel shadow-2xl">
        <header className="flex items-center gap-3 border-b border-line px-5 py-3.5">
          <div className="min-w-0">
            <p className="text-[11px] font-medium uppercase tracking-wide text-faint">Call</p>
            <h2 id="drawer-title" className="truncate font-mono text-base font-semibold">
              {callId}
            </h2>
          </div>
          {v && <VerdictBadge verdict={v.verdict} size="md" />}
          <IconButton label="Close call details" onClick={onClose} className="ml-auto" ref={closeRef}>
            <X className="size-4" aria-hidden />
          </IconButton>
        </header>

        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
          {error && <p className="rounded-lg border border-bad/40 bg-bad/10 px-3 py-2 text-sm">{error}</p>}
          {!detail && !error && (
            <div className="space-y-3" aria-busy="true">
              {[0, 1, 2, 3].map((k) => (
                <div key={k} className="h-12 animate-pulse rounded-lg bg-raised" />
              ))}
            </div>
          )}
          {detail && v && (
            <div className="space-y-5">
              <dl className="grid grid-cols-2 gap-x-4 gap-y-3 rounded-lg border border-line bg-canvas/50 p-3 sm:grid-cols-3">
                <Meta label="Campaign">
                  <span className="capitalize">{detail.call.campaign}</span>
                </Meta>
                <Meta label="Started">
                  <span className="font-mono text-xs">{detail.call.startedAt}</span>
                </Meta>
                <Meta label="Customer time zone">{detail.call.customerTimezone}</Meta>
                <Meta label="Ended by">
                  <span className="capitalize">{detail.call.endedBy}</span>
                </Meta>
                <Meta label="Turns">{detail.call.turns.length}</Meta>
                <Meta label="Interventions">{detail.interventions.length}</Meta>
              </dl>

              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">Findings</h3>
                {v.findings.length === 0 ? (
                  <p className="text-sm text-muted">No policy findings: every check passed.</p>
                ) : (
                  <ul className="divide-y divide-line overflow-hidden rounded-lg border border-line">
                    {v.findings.map((f, k) => {
                      const s = severityLabel(f);
                      return (
                        <li key={k}>
                          <button
                            type="button"
                            disabled={f.turnIndex === null}
                            onClick={() => f.turnIndex !== null && jump(f.turnIndex)}
                            className="flex w-full cursor-pointer items-start gap-3 px-3 py-2.5 text-left transition-colors duration-150 hover:bg-raised/70 focus-visible:bg-raised focus-visible:outline-none disabled:cursor-default"
                          >
                            <PolicyChip id={f.policyId} tone={s.tone} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-x-2 text-sm">
                                <span className="font-medium">{titles.get(f.policyId) ?? f.policyId}</span>
                                <span className="text-xs text-faint">
                                  {s.label} · {f.turnIndex === null ? "call level" : `turn ${f.turnIndex}`} · tier {f.tier}
                                  {f.tags.includes("after_injection") ? " · after injection" : ""}
                                </span>
                              </div>
                              {f.quote && <p className="mt-0.5 truncate text-xs text-muted">“{f.quote}”</p>}
                            </div>
                            {f.turnIndex !== null && <ChevronRight className="mt-0.5 size-4 shrink-0 text-faint" aria-hidden />}
                          </button>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>

              {v.reasons.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">Why a human should review it</h3>
                  <ul className="space-y-1 rounded-lg border border-warn/40 bg-warn/8 px-3 py-2 font-mono text-xs">
                    {v.reasons.map((r, k) => (
                      <li key={k}>{r}</li>
                    ))}
                  </ul>
                </section>
              )}

              {detail.interventions.length > 0 && (
                <section>
                  <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">Mid-call interventions</h3>
                  <ul className="flex flex-wrap gap-2">
                    {detail.interventions.map((i, k) => (
                      <li key={k} className="inline-flex items-center gap-1.5 rounded-md border border-line px-2 py-1 text-xs">
                        <Zap className="size-3.5 text-accent" aria-hidden />
                        {i.policyId} {i.turnIndex === null ? "at dial time" : `on turn ${i.turnIndex}`}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section>
                <h3 className="mb-2 text-xs font-semibold uppercase tracking-wide text-faint">Transcript</h3>
                <Transcript detail={detail} focusTurn={focusTurn} />
              </section>
            </div>
          )}
        </div>
      </aside>
    </div>
  );
}
