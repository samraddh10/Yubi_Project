/** Number and time formatting for the dashboard. Pure functions, no React. */

const int = new Intl.NumberFormat("en-US");

export function fmtInt(n: number | null | undefined): string {
  return n === null || n === undefined || !Number.isFinite(n) ? "–" : int.format(Math.round(n));
}

/** k / n as a percentage with one decimal, or "–" when n is 0. */
export function pct(k: number, n: number): string {
  return n > 0 ? `${((100 * k) / n).toFixed(1)}%` : "–";
}

/** A proportion in [0, 1] to three decimals. */
export function fmt3(x: number | null | undefined): string {
  return x === null || x === undefined || !Number.isFinite(x) ? "–" : x.toFixed(3);
}

/** Milliseconds as m:ss, or h:mm:ss past an hour. */
export function clock(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Milliseconds since the audit started, as m:ss.t. */
export function offset(ms: number): string {
  return `${clock(ms)}.${Math.floor((ms % 1000) / 100)}`;
}
