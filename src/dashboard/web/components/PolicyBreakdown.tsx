import { ListChecks } from "lucide-react";
import type { Counters, PolicyInfo } from "../api.ts";
import { fmtInt } from "../lib/format.ts";
import { Card, CardHeader, Swatch } from "./ui.tsx";

/**
 * One row per policy: a stacked bar of calls that FAILed on it and calls sent to review for it, with the exact
 * counts beside it (the table is the accessible view of the bars). Bars share one scale, the busiest policy.
 */
export function PolicyBreakdown({ policies, counters }: { policies: PolicyInfo[]; counters: Counters | null }) {
  const fail = (id: PolicyInfo["id"]) => counters?.failByPolicy[id] ?? 0;
  const review = (id: PolicyInfo["id"]) => counters?.reviewByPolicy[id] ?? 0;
  const max = Math.max(1, ...policies.map((p) => fail(p.id) + review(p.id)));

  // The card fills its grid cell, and the table its card, so this column ends level with the charts beside it.
  return (
    <Card className="flex h-full flex-col">
      <CardHeader
        title="Policy breakdown"
        subtitle="Calls that failed on each policy, or were sent to a human for it"
        icon={ListChecks}
        actions={
          <div className="flex items-center gap-3 text-xs text-muted">
            <span className="inline-flex items-center gap-1.5">
              <Swatch className="bg-bad" /> Fail
            </span>
            <span className="inline-flex items-center gap-1.5">
              <Swatch className="bg-warn" /> Review
            </span>
          </div>
        }
      />
      <div className="flex-1 overflow-x-auto">
        <table className="h-full w-full text-sm">
          <thead>
            <tr className="text-left text-xs text-faint">
              <th scope="col" className="px-4 py-2 font-medium">Policy</th>
              <th scope="col" className="w-[34%] min-w-24 px-2 py-2 font-medium">
                <span className="sr-only">Share of calls</span>
              </th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Fail</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Review</th>
              <th scope="col" className="px-2 py-2 text-right font-medium">Interv.</th>
              <th scope="col" className="hidden px-4 py-2 text-right font-medium sm:table-cell">Check</th>
            </tr>
          </thead>
          <tbody>
            {policies.map((p) => {
              const f = fail(p.id);
              const r = review(p.id);
              return (
                <tr key={p.id} className="border-t border-line/70 transition-colors duration-150 hover:bg-raised/60">
                  <td className="px-4 py-2.5" title={p.rule}>
                    <div className="flex min-w-0 items-baseline gap-2">
                      <span className="font-mono text-xs font-semibold text-muted">{p.id}</span>
                      <span className="max-w-[11rem] truncate sm:max-w-none">{p.title}</span>
                    </div>
                  </td>
                  <td className="px-2 py-2.5">
                    <div className="flex h-2.5 w-full items-center gap-0.5" title={`${p.id}: ${fmtInt(f)} fail, ${fmtInt(r)} review`}>
                      {f > 0 && <div className="h-full rounded-l-sm rounded-r-[1px] bg-bad transition-[width] duration-300" style={{ width: `${(100 * f) / max}%` }} />}
                      {r > 0 && <div className="h-full rounded-r-sm rounded-l-[1px] bg-warn transition-[width] duration-300" style={{ width: `${(100 * r) / max}%` }} />}
                      {f + r === 0 && <div className="h-px w-full bg-line" />}
                    </div>
                  </td>
                  <td className="px-2 py-2.5 text-right tabular-nums">{fmtInt(f)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-muted">{fmtInt(r)}</td>
                  <td className="px-2 py-2.5 text-right tabular-nums text-muted">{p.intervene ? fmtInt(counters?.interventionsByPolicy[p.id] ?? 0) : "–"}</td>
                  <td className="hidden px-4 py-2.5 text-right sm:table-cell">
                    <span className="rounded bg-raised px-1.5 py-0.5 text-[11px] font-medium text-muted">{p.tier === 1 ? "Semantic" : p.semanticBackup ? "Rule + semantic" : "Rule"}</span>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </Card>
  );
}
