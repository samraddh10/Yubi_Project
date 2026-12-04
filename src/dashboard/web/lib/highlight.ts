/**
 * Splits a turn's text into plain and marked segments, one mark per finding quote, so the transcript can show
 * exactly which words were the evidence. Pure and framework-free, so it is unit-tested (tests/unit/highlight.test.ts).
 * Overlapping quotes merge into one mark that carries every policy and the most serious severity.
 */

export type Severity = "high" | "medium" | "low";

export interface Evidence {
  quote: string;
  severity: Severity;
  policyId: string;
}

export interface Segment {
  text: string;
  mark?: { severity: Severity; policyIds: string[] };
}

const RANK: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

export function segments(text: string, evidence: readonly Evidence[]): Segment[] {
  const spans: Array<{ start: number; end: number; severity: Severity; policyIds: string[] }> = [];
  for (const e of evidence) {
    if (!e.quote) continue;
    const start = text.indexOf(e.quote);
    if (start < 0) continue;
    spans.push({ start, end: start + e.quote.length, severity: e.severity, policyIds: [e.policyId] });
  }
  spans.sort((a, b) => a.start - b.start || b.end - a.end);

  const merged: typeof spans = [];
  for (const span of spans) {
    const last = merged[merged.length - 1];
    if (last && span.start < last.end) {
      last.end = Math.max(last.end, span.end);
      if (RANK[span.severity] > RANK[last.severity]) last.severity = span.severity;
      for (const p of span.policyIds) if (!last.policyIds.includes(p)) last.policyIds.push(p);
    } else {
      merged.push({ ...span, policyIds: [...span.policyIds] });
    }
  }

  const out: Segment[] = [];
  let pos = 0;
  for (const span of merged) {
    if (span.start > pos) out.push({ text: text.slice(pos, span.start) });
    out.push({ text: text.slice(span.start, span.end), mark: { severity: span.severity, policyIds: span.policyIds.sort() } });
    pos = span.end;
  }
  if (pos < text.length) out.push({ text: text.slice(pos) });
  return out;
}
