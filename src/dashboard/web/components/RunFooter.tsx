import { CircleCheck, CircleX, Database, LoaderCircle } from "lucide-react";
import type { FinalReport, RunInfo } from "../api.ts";
import { fmtInt } from "../lib/format.ts";

/** The run's inputs and, once it ends, the I1 conservation equation: every record ends as a verdict, a DLQ entry or a duplicate. */
export function RunFooter({ run, final }: { run: RunInfo | null; final: FinalReport | null }) {
  const c = final?.conservation;
  return (
    <footer className="flex flex-col gap-2 rounded-xl border border-line bg-panel px-4 py-3 text-xs text-muted lg:flex-row lg:items-center">
      <div className="flex min-w-0 items-center gap-2">
        <Database className="size-3.5 shrink-0 text-faint" aria-hidden />
        <span className="truncate font-mono" title={run?.sources.join("\n")}>
          {run ? run.sources.join(" · ") : "–"}
        </span>
      </div>
      <div className="flex shrink-0 items-center gap-2 lg:ml-auto">
        {!c ? (
          <>
            <LoaderCircle className="size-3.5 text-faint motion-safe:animate-spin" aria-hidden />
            <span>I1 conservation is checked when the run ends</span>
          </>
        ) : (
          <>
            {c.ok ? <CircleCheck className="size-3.5 text-good" aria-hidden /> : <CircleX className="size-3.5 text-bad" aria-hidden />}
            <span className="text-ink">I1 conservation {c.ok ? "OK" : "BROKEN"}</span>
            <span className="tabular-nums">
              ingested {fmtInt(c.ingested)} = {fmtInt(c.verdicts)} verdicts + {fmtInt(c.dlq)} DLQ + {fmtInt(c.duplicates)} duplicates
            </span>
          </>
        )}
      </div>
    </footer>
  );
}
