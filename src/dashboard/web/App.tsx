import { useCallback, useEffect, useState } from "react";
import { useAuditStream } from "./api.ts";
import { Accuracy } from "./components/Accuracy.tsx";
import { CallDrawer } from "./components/CallDrawer.tsx";
import { CallFeed } from "./components/CallFeed.tsx";
import { Header } from "./components/Header.tsx";
import { KpiRow } from "./components/KpiRow.tsx";
import { PolicyBreakdown } from "./components/PolicyBreakdown.tsx";
import { RunFooter } from "./components/RunFooter.tsx";
import { Throughput, VerdictMix } from "./components/RunCharts.tsx";

type Theme = "dark" | "light";

function initialTheme(): Theme {
  const saved = localStorage.getItem("vaa-theme");
  if (saved === "dark" || saved === "light") return saved;
  return window.matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

export function App() {
  const state = useAuditStream();
  const [theme, setTheme] = useState<Theme>(initialTheme);
  const [selected, setSelected] = useState<string | null>(null);
  const close = useCallback(() => setSelected(null), []);

  useEffect(() => {
    document.documentElement.classList.toggle("dark", theme === "dark");
    localStorage.setItem("vaa-theme", theme);
  }, [theme]);

  const done = state.final !== null;
  const complete = done ? state.perSecond : state.perSecond.slice(0, -1);
  const rate = complete.length ? complete[complete.length - 1]! : 0;

  return (
    <div className="min-h-full">
      <Header connection={state.connection} run={state.run} final={state.final} theme={theme} onToggleTheme={() => setTheme((t) => (t === "dark" ? "light" : "dark"))} />
      <main className="mx-auto max-w-[1600px] space-y-4 px-4 py-5 sm:px-6">
        <KpiRow counters={state.counters} rate={rate} final={state.final} />
        <div className="grid grid-cols-1 gap-4 xl:grid-cols-3">
          <div className="min-w-0 xl:col-span-2">
            <PolicyBreakdown policies={state.policies} counters={state.counters} />
          </div>
          <div className="grid min-w-0 grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-1">
            <Throughput perSecond={state.perSecond} done={done} />
            <VerdictMix counters={state.counters} />
          </div>
        </div>
        <CallFeed feed={state.feed} counters={state.counters} policies={state.policies} selected={selected} onSelect={setSelected} />
        {state.final && state.final.evaluation.length > 0 && <Accuracy evaluation={state.final.evaluation} policies={state.policies} />}
        <RunFooter run={state.run} final={state.final} />
      </main>
      {selected && <CallDrawer callId={selected} policies={state.policies} onClose={close} />}
    </div>
  );
}
