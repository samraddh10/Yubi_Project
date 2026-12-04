import { Moon, ShieldCheck, Sun } from "lucide-react";
import { useEffect, useState } from "react";
import type { Connection, FinalReport, RunInfo } from "../api.ts";
import { clock } from "../lib/format.ts";
import { cx, IconButton } from "./ui.tsx";

function LiveStatus({ connection, done }: { connection: Connection; done: boolean }) {
  const { label, dot, ring } = done
    ? { label: "Run complete", dot: "bg-good", ring: "ring-good/30" }
    : connection === "live"
      ? { label: "Live · auditing", dot: "bg-accent motion-safe:animate-pulse", ring: "ring-accent/35" }
      : connection === "connecting"
        ? { label: "Connecting", dot: "bg-faint", ring: "ring-line" }
        : { label: "Reconnecting", dot: "bg-warn motion-safe:animate-pulse", ring: "ring-warn/40" };
  return (
    <span role="status" className={cx("inline-flex items-center gap-2 whitespace-nowrap rounded-full px-2.5 py-1 text-xs font-medium ring-1 ring-inset", ring)}>
      <span aria-hidden className={cx("size-2 rounded-full", dot)} />
      {label}
    </span>
  );
}

/** Wall time since the run started; frozen at the server's run time once the run is done. */
function Elapsed({ run, final }: { run: RunInfo | null; final: FinalReport | null }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (final || !run) return;
    const id = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(id);
  }, [final, run]);
  if (!run) return null;
  const ms = final ? final.performance.wallMs : now - run.startedAt;
  return (
    <span className="hidden text-xs text-muted tabular-nums sm:inline">
      {final ? "Run time" : "Elapsed"} <span className="font-medium text-ink">{clock(ms)}</span>
    </span>
  );
}

export function Header({
  connection,
  run,
  final,
  theme,
  onToggleTheme,
}: {
  connection: Connection;
  run: RunInfo | null;
  final: FinalReport | null;
  theme: "dark" | "light";
  onToggleTheme: () => void;
}) {
  return (
    <header className="sticky top-0 z-30 border-b border-line bg-canvas/85 backdrop-blur-md">
      <div className="mx-auto flex h-14 max-w-[1600px] items-center gap-3 px-4 sm:px-6">
        <span className="inline-flex size-8 items-center justify-center rounded-lg bg-accent/12 ring-1 ring-inset ring-accent/30">
          <ShieldCheck className="size-4.5 text-accent" aria-hidden />
        </span>
        <div className="leading-tight">
          <h1 className="text-[15px] font-semibold tracking-tight">Voice Agent Audit</h1>
          <p className="hidden text-xs text-faint sm:block">Policy compliance monitor</p>
        </div>
        <div className="ml-auto flex items-center gap-3">
          <Elapsed run={run} final={final} />
          <LiveStatus connection={connection} done={final !== null} />
          <IconButton label={theme === "dark" ? "Switch to light theme" : "Switch to dark theme"} onClick={onToggleTheme}>
            {theme === "dark" ? <Sun className="size-4" aria-hidden /> : <Moon className="size-4" aria-hidden />}
          </IconButton>
        </div>
      </div>
    </header>
  );
}
