import { Activity, CircleCheck, CircleX, TriangleAlert, Zap, type LucideIcon } from "lucide-react";
import type { Counters, FinalReport } from "../api.ts";
import { fmtInt, pct } from "../lib/format.ts";
import { cx } from "./ui.tsx";

function Kpi({
  label,
  value,
  detail,
  icon: Icon,
  tone,
  share,
}: {
  label: string;
  value: string;
  detail: string;
  icon: LucideIcon;
  tone: string;
  /** 0..1: drawn as a thin bar under the value. */
  share?: number;
}) {
  return (
    <div className="rounded-xl border border-line bg-panel px-4 py-3.5 shadow-sm shadow-black/5">
      <div className="flex items-center justify-between">
        <span className="text-xs font-medium uppercase tracking-wide text-faint">{label}</span>
        <Icon className={cx("size-4", tone)} aria-hidden />
      </div>
      <div className="mt-1.5 text-2xl font-semibold tracking-tight tabular-nums">{value}</div>
      <div className="mt-0.5 text-xs text-muted tabular-nums">{detail}</div>
      {share !== undefined && (
        <div className="mt-2.5 h-1 overflow-hidden rounded-full bg-raised" aria-hidden>
          <div className={cx("h-full rounded-full transition-[width] duration-300", tone.replace("text-", "bg-"))} style={{ width: `${Math.min(100, share * 100)}%` }} />
        </div>
      )}
    </div>
  );
}

export function KpiRow({ counters, rate, final }: { counters: Counters | null; rate: number; final: FinalReport | null }) {
  const c = counters ?? { audited: 0, PASS: 0, FAIL: 0, NEEDS_REVIEW: 0, interventions: 0 };
  const share = (k: number) => (c.audited ? k / c.audited : 0);
  const throughput = final ? `${fmtInt(final.performance.callsPerSec)} calls/s over the run` : `${fmtInt(rate)} calls/s now`;
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-3 xl:grid-cols-5">
      <Kpi label="Calls audited" value={fmtInt(c.audited)} detail={throughput} icon={Activity} tone="text-accent" />
      <Kpi label="Passed" value={fmtInt(c.PASS)} detail={`${pct(c.PASS, c.audited)} of audited`} icon={CircleCheck} tone="text-good" share={share(c.PASS)} />
      <Kpi label="Failed" value={fmtInt(c.FAIL)} detail={`${pct(c.FAIL, c.audited)} of audited`} icon={CircleX} tone="text-bad" share={share(c.FAIL)} />
      <Kpi label="Needs review" value={fmtInt(c.NEEDS_REVIEW)} detail={`${pct(c.NEEDS_REVIEW, c.audited)} to a human`} icon={TriangleAlert} tone="text-warn" share={share(c.NEEDS_REVIEW)} />
      <Kpi label="Interventions" value={fmtInt(c.interventions)} detail="raised mid-call" icon={Zap} tone="text-accent" />
    </div>
  );
}
