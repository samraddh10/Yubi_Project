import { Gauge, PieChart } from "lucide-react";
import { useId, useState, type MouseEvent } from "react";
import type { Counters } from "../api.ts";
import { fmtInt, pct } from "../lib/format.ts";
import { Card, CardHeader, Empty, Swatch, VERDICT_STYLE } from "./ui.tsx";

const W = 320;
const H = 96;

/** Calls audited per second, as an area chart with a hover crosshair. One series, so no legend. */
export function Throughput({ perSecond, done }: { perSecond: number[]; done: boolean }) {
  const [hover, setHover] = useState<number | null>(null);
  const gradient = useId();
  // The last second is still filling while the run is live, so it is left out until the run ends.
  const series = done ? perSecond : perSecond.slice(0, -1);
  const peak = Math.max(0, ...series);
  const avg = series.length ? series.reduce((a, b) => a + b, 0) / series.length : 0;
  const now = series.length ? series[series.length - 1]! : 0;
  const scaleY = Math.max(1, peak) * 1.15;
  const x = (i: number) => (series.length <= 1 ? W / 2 : (i / (series.length - 1)) * W);
  const y = (v: number) => H - (v / scaleY) * H;
  const line = series.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join("");
  const area = series.length ? `${line}L${x(series.length - 1).toFixed(1)},${H}L${x(0).toFixed(1)},${H}Z` : "";

  const onMove = (e: MouseEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    const i = Math.round(((e.clientX - box.left) / box.width) * (series.length - 1));
    setHover(series.length ? Math.max(0, Math.min(series.length - 1, i)) : null);
  };

  return (
    <Card>
      <CardHeader title="Throughput" subtitle="Calls audited per second" icon={Gauge} />
      <div className="px-4 pt-3 pb-4">
        <div className="flex items-baseline gap-4 text-xs text-muted">
          <span>
            <span className="text-xl font-semibold text-ink tabular-nums">{fmtInt(done ? avg : now)}</span> {done ? "avg calls/s" : "calls/s"}
          </span>
          <span className="tabular-nums">peak {fmtInt(peak)}</span>
          {!done && <span className="tabular-nums">avg {fmtInt(avg)}</span>}
        </div>
        {series.length < 2 ? (
          <Empty>Waiting for the first full second…</Empty>
        ) : (
          <div className="relative mt-3">
            <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="h-28 w-full overflow-visible" onMouseMove={onMove} onMouseLeave={() => setHover(null)} role="img" aria-label={`Throughput: peak ${fmtInt(peak)} calls per second, average ${fmtInt(avg)}`}>
              <defs>
                <linearGradient id={gradient} x1="0" x2="0" y1="0" y2="1">
                  <stop offset="0%" stopColor="var(--accent)" stopOpacity="0.28" />
                  <stop offset="100%" stopColor="var(--accent)" stopOpacity="0.02" />
                </linearGradient>
              </defs>
              {[0.25, 0.5, 0.75].map((f) => (
                <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} stroke="var(--line)" strokeWidth="1" vectorEffect="non-scaling-stroke" strokeDasharray="2 4" />
              ))}
              <path d={area} fill={`url(#${gradient})`} />
              <path d={line} fill="none" stroke="var(--accent)" strokeWidth="2" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
              {hover !== null && <line x1={x(hover)} x2={x(hover)} y1="0" y2={H} stroke="var(--faint)" strokeWidth="1" vectorEffect="non-scaling-stroke" />}
            </svg>
            {hover !== null && (
              <div
                className="pointer-events-none absolute -top-2 z-10 -translate-x-1/2 -translate-y-full rounded-md border border-line bg-panel px-2 py-1 text-xs shadow-lg"
                style={{ left: `${(x(hover) / W) * 100}%` }}
              >
                <span className="text-muted">second {hover + 1}</span> · <span className="font-semibold tabular-nums">{fmtInt(series[hover]!)}</span> calls
              </div>
            )}
            <div className="mt-1 flex justify-between text-[11px] text-faint tabular-nums">
              <span>0 s</span>
              <span>{series.length} s</span>
            </div>
          </div>
        )}
      </div>
    </Card>
  );
}

/** The verdict split as one 100% bar, every segment labelled with its count and share. */
export function VerdictMix({ counters }: { counters: Counters | null }) {
  const total = counters?.audited ?? 0;
  const parts = (["PASS", "FAIL", "NEEDS_REVIEW"] as const).map((k) => ({ k, n: counters?.[k] ?? 0, s: VERDICT_STYLE[k] }));
  return (
    <Card>
      <CardHeader title="Verdict mix" subtitle={`${fmtInt(total)} calls`} icon={PieChart} />
      <div className="px-4 py-4">
        <div className="flex h-3 w-full gap-0.5 overflow-hidden rounded-full bg-raised" role="img" aria-label={parts.map((p) => `${p.s.label} ${pct(p.n, total)}`).join(", ")}>
          {parts.map((p) => (p.n > 0 ? <div key={p.k} className={`${p.s.fill} h-full transition-[width] duration-300`} style={{ width: `${(100 * p.n) / Math.max(1, total)}%` }} /> : null))}
        </div>
        <ul className="mt-3 space-y-1.5 text-sm">
          {parts.map((p) => (
            <li key={p.k} className="flex items-center gap-2">
              <Swatch className={p.s.fill} />
              <p.s.icon className={`size-3.5 ${p.s.text}`} aria-hidden />
              <span>{p.k === "NEEDS_REVIEW" ? "Needs review" : p.s.label}</span>
              <span className="ml-auto tabular-nums">{fmtInt(p.n)}</span>
              <span className="w-14 text-right text-xs text-muted tabular-nums">{pct(p.n, total)}</span>
            </li>
          ))}
        </ul>
      </div>
    </Card>
  );
}
