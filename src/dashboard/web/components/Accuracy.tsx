import { Target } from "lucide-react";
import { useState } from "react";
import type { PolicyInfo, Rate, SetEval } from "../api.ts";
import { fmt3, fmtInt } from "../lib/format.ts";
import { Card, CardHeader, cx } from "./ui.tsx";

/** A value with its 95% interval: the number, plus a 0–1 track with the interval band and a point. */
function RateCell({ rate }: { rate: Rate }) {
  if (rate.n === 0 || rate.value === null) return <span className="text-faint">–</span>;
  const lo = rate.ci.lo ?? rate.value;
  const hi = rate.ci.hi ?? rate.value;
  return (
    <div className="flex items-center justify-end gap-3" title={`${fmt3(rate.value)} (95% CI ${fmt3(lo)}–${fmt3(hi)}), ${rate.k}/${rate.n}`}>
      <span className="tabular-nums">{fmt3(rate.value)}</span>
      <span className="relative hidden h-1.5 w-24 rounded-full bg-raised sm:block" aria-hidden>
        <span className="absolute inset-y-0 rounded-full bg-accent/35" style={{ left: `${lo * 100}%`, width: `${Math.max(1.5, (hi - lo) * 100)}%` }} />
        <span className="absolute top-1/2 size-2 -translate-x-1/2 -translate-y-1/2 rounded-full bg-accent ring-2 ring-panel" style={{ left: `${rate.value * 100}%` }} />
      </span>
      <span className="hidden w-24 text-xs text-faint tabular-nums md:inline">
        {fmt3(lo)}–{fmt3(hi)}
      </span>
    </div>
  );
}

function Stat({ label, rate, invert }: { label: string; rate: Rate; invert?: boolean }) {
  const v = rate.value;
  const tone = v === null ? "" : invert ? (v > 0.05 ? "text-bad" : "text-good") : v >= 0.9 ? "text-good" : v >= 0.7 ? "text-warn" : "text-bad";
  return (
    <div className="rounded-lg border border-line px-3 py-2">
      <div className="text-[11px] font-medium uppercase tracking-wide text-faint">{label}</div>
      <div className={cx("text-lg font-semibold tabular-nums", tone)}>{v === null ? "–" : `${(v * 100).toFixed(1)}%`}</div>
      <div className="text-[11px] text-faint tabular-nums">
        {fmtInt(rate.k)} / {fmtInt(rate.n)}
      </div>
    </div>
  );
}

/**
 * Accuracy against ground truth, shown when the run ends: one tab per labelled set (development, held-out,
 * fixtures). Call level: a policy counts as caught when the call FAILs on it. Intervals are 95% Wilson.
 */
export function Accuracy({ evaluation, policies }: { evaluation: SetEval[]; policies: PolicyInfo[] }) {
  const [tab, setTab] = useState(() => Math.max(0, evaluation.findIndex((e) => /held-out/i.test(e.name))));
  const e = evaluation[Math.min(tab, evaluation.length - 1)];
  if (!e) return null;
  const titles = new Map(policies.map((p) => [p.id, p.title]));

  return (
    <Card>
      <CardHeader
        title="Accuracy against ground truth"
        subtitle="Labels are joined after the audit, never seen by it · call level · 95% Wilson intervals"
        icon={Target}
        actions={
          <div role="tablist" aria-label="Labelled set" className="flex gap-1">
            {evaluation.map((set, k) => (
              <button
                key={set.name}
                type="button"
                role="tab"
                aria-selected={k === tab}
                onClick={() => setTab(k)}
                className={cx(
                  "cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent",
                  k === tab ? "bg-raised text-ink ring-1 ring-inset ring-line" : "text-muted hover:bg-raised/70 hover:text-ink",
                )}
              >
                {set.name}
              </button>
            ))}
          </div>
        }
      />
      <div className="grid grid-cols-2 gap-3 px-4 pt-4 md:grid-cols-5">
        <Stat label="Precision (all policies)" rate={e.micro.precision} />
        <Stat label="Recall (all policies)" rate={e.micro.recall} />
        <Stat label="Violating calls passed" rate={e.callLevel.missedViolations} invert />
        <Stat label="Compliant calls failed" rate={e.callLevel.falseAlarms} invert />
        <Stat label="Sent to review" rate={e.callLevel.reviewRate} invert />
      </div>
      <div className="overflow-x-auto px-1 pt-3 pb-2">
        <table className="w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-faint">
              <th scope="col" className="px-3 py-2 font-medium">Policy</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Violations</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Precision</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Recall</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Evidence turn</th>
              <th scope="col" className="px-3 py-2 text-right font-medium">Near misses failed</th>
            </tr>
          </thead>
          <tbody>
            {e.policies.map((p) => (
              <tr key={p.policyId} className="border-t border-line/70">
                <td className="px-3 py-2">
                  <span className="font-mono text-xs font-semibold text-muted">{p.policyId}</span> <span className="ml-1">{titles.get(p.policyId) ?? ""}</span>
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{fmtInt(p.positives)}</td>
                <td className="px-2 py-2">
                  <RateCell rate={p.precision} />
                </td>
                <td className="px-2 py-2">
                  <RateCell rate={p.recall} />
                </td>
                <td className="px-2 py-2 text-right tabular-nums">{fmt3(p.evidenceTurn.value)}</td>
                <td className={cx("px-3 py-2 text-right tabular-nums", p.nearMiss.fail > 0 && "text-bad")}>
                  {p.nearMiss.calls ? `${p.nearMiss.fail} / ${p.nearMiss.calls}` : "–"}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
