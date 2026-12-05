import { PhoneCall, Search, Zap } from "lucide-react";
import { useDeferredValue, useMemo, useState } from "react";
import { FEED_LIMIT, type Counters, type FeedItem, type PolicyInfo } from "../api.ts";
import { fmtInt, offset } from "../lib/format.ts";
import { Card, CardHeader, cx, Empty, PolicyChip, VerdictBadge } from "./ui.tsx";

type Filter = "all" | "FAIL" | "NEEDS_REVIEW" | "PASS" | "interventions";

const FILTERS: Array<{ key: Filter; label: string }> = [
  { key: "all", label: "All" },
  { key: "FAIL", label: "Failed" },
  { key: "NEEDS_REVIEW", label: "Review" },
  { key: "PASS", label: "Passed" },
  { key: "interventions", label: "Interventions" },
];

const SHOW = 300;

/** The newest audited calls, filterable by verdict and searchable by call id. Rows open the call drawer. */
export function CallFeed({
  feed,
  counters,
  policies,
  selected,
  onSelect,
}: {
  feed: FeedItem[];
  counters: Counters | null;
  policies: PolicyInfo[];
  selected: string | null;
  onSelect: (callId: string) => void;
}) {
  const [filter, setFilter] = useState<Filter>("all");
  const [query, setQuery] = useState("");
  const q = useDeferredValue(query.trim().toLowerCase());
  const titles = useMemo(() => new Map(policies.map((p) => [p.id, p.title])), [policies]);

  const rows = useMemo(() => {
    const out: FeedItem[] = [];
    for (const item of feed) {
      if (filter === "interventions" ? item.interventions === 0 : filter !== "all" && item.verdict !== filter) continue;
      if (q && !item.callId.toLowerCase().includes(q)) continue;
      out.push(item);
      if (out.length >= SHOW) break;
    }
    return out;
  }, [feed, filter, q]);

  const total = (f: Filter): number | null => {
    if (!counters) return null;
    if (f === "all") return counters.audited;
    if (f === "interventions") return null;
    return counters[f];
  };

  return (
    <Card className="flex min-h-0 flex-col">
      <CardHeader
        title="Live calls"
        subtitle={`Newest first · the latest ${fmtInt(FEED_LIMIT)} calls are kept in the browser`}
        icon={PhoneCall}
        actions={
          <label className="relative block">
            <span className="sr-only">Filter by call id</span>
            <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-faint" aria-hidden />
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Search call id"
              className="h-8 w-48 rounded-md border border-line bg-canvas pr-2 pl-8 text-sm placeholder:text-faint focus-visible:border-accent focus-visible:outline-none"
            />
          </label>
        }
      />
      <div role="tablist" aria-label="Filter calls by verdict" className="flex flex-wrap gap-1 border-b border-line px-3 py-2">
        {FILTERS.map((f) => {
          const n = total(f.key);
          const active = filter === f.key;
          return (
            <button
              key={f.key}
              role="tab"
              aria-selected={active}
              type="button"
              onClick={() => setFilter(f.key)}
              className={cx(
                "inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-accent",
                active ? "bg-raised text-ink ring-1 ring-inset ring-line" : "text-muted hover:bg-raised/70 hover:text-ink",
              )}
            >
              {f.label}
              {n !== null && <span className="text-faint tabular-nums">{fmtInt(n)}</span>}
            </button>
          );
        })}
      </div>
      {/* relative: the rows' screen-reader-only labels are absolutely positioned; without a positioned box here they
          escape this scroll area and stretch the page by the full height of the table. */}
      <div className="relative max-h-[520px] min-h-0 flex-1 overflow-auto">
        {rows.length === 0 ? (
          <Empty>{feed.length ? "No calls match this filter." : "Waiting for the first verdict…"}</Empty>
        ) : (
          <table className="w-full text-sm">
            <thead className="sticky top-0 z-10 bg-panel text-left text-xs text-faint shadow-[0_1px_0_var(--line)]">
              <tr>
                <th scope="col" className="px-4 py-2 font-medium">Call</th>
                <th scope="col" className="px-2 py-2 font-medium">Campaign</th>
                <th scope="col" className="px-2 py-2 font-medium">Verdict</th>
                <th scope="col" className="px-2 py-2 font-medium">Policies</th>
                <th scope="col" className="px-2 py-2 text-right font-medium">Interv.</th>
                <th scope="col" className="px-4 py-2 text-right font-medium">At</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((item) => (
                <tr
                  key={item.seq}
                  tabIndex={0}
                  aria-selected={selected === item.callId}
                  onClick={() => onSelect(item.callId)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      onSelect(item.callId);
                    }
                  }}
                  className={cx(
                    "cursor-pointer border-t border-line/60 transition-colors duration-150 hover:bg-raised/70 focus-visible:bg-raised focus-visible:outline-none",
                    selected === item.callId && "bg-accent/8",
                  )}
                >
                  <td className="px-4 py-2 font-mono text-[13px]">{item.callId}</td>
                  <td className="px-2 py-2 capitalize text-muted">{item.campaign}</td>
                  <td className="px-2 py-2">
                    <VerdictBadge verdict={item.verdict} />
                  </td>
                  <td className="px-2 py-2">
                    <div className="flex flex-wrap gap-1">
                      {item.fail.map((p) => (
                        <PolicyChip key={p} id={p} tone="fail" title={`Failed: ${titles.get(p) ?? p}`} />
                      ))}
                      {item.review.map((p) => (
                        <PolicyChip key={p} id={p} tone="review" title={`Review: ${titles.get(p) ?? p}`} />
                      ))}
                      {item.fail.length + item.review.length === 0 && <span className="text-faint">–</span>}
                    </div>
                  </td>
                  <td className="px-2 py-2 text-right tabular-nums">
                    {item.interventions ? (
                      <span className="inline-flex items-center gap-1 text-ink">
                        <Zap className="size-3.5 text-accent" aria-hidden />
                        {item.interventions}
                      </span>
                    ) : (
                      <span className="text-faint">–</span>
                    )}
                  </td>
                  <td className="px-4 py-2 text-right font-mono text-xs text-faint tabular-nums">{offset(item.t)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </Card>
  );
}
