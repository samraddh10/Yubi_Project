import { CircleCheck, CircleX, TriangleAlert, type LucideIcon } from "lucide-react";
import type { ComponentPropsWithRef, ReactNode } from "react";
import type { VerdictKind } from "../api.ts";

/** Shared building blocks. Status colour always comes with an icon and a text label, never alone. */

export function cx(...parts: Array<string | false | null | undefined>): string {
  return parts.filter(Boolean).join(" ");
}

export function Card({ className, children }: { className?: string; children: ReactNode }) {
  return <section className={cx("rounded-xl border border-line bg-panel shadow-sm shadow-black/5", className)}>{children}</section>;
}

export function CardHeader({ title, subtitle, icon: Icon, actions }: { title: string; subtitle?: ReactNode; icon?: LucideIcon; actions?: ReactNode }) {
  return (
    <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b border-line px-4 py-3">
      {Icon && <Icon className="size-4 shrink-0 text-faint" aria-hidden />}
      <div className="min-w-0">
        <h2 className="text-sm font-semibold leading-5">{title}</h2>
        {subtitle && <p className="text-xs leading-4 text-faint">{subtitle}</p>}
      </div>
      {actions && <div className="ml-auto flex items-center gap-2">{actions}</div>}
    </header>
  );
}

export const VERDICT_STYLE: Record<VerdictKind, { label: string; icon: LucideIcon; text: string; bg: string; fill: string }> = {
  PASS: { label: "Pass", icon: CircleCheck, text: "text-good", bg: "bg-good/12 ring-good/30", fill: "bg-good" },
  FAIL: { label: "Fail", icon: CircleX, text: "text-bad", bg: "bg-bad/12 ring-bad/30", fill: "bg-bad" },
  NEEDS_REVIEW: { label: "Review", icon: TriangleAlert, text: "text-warn", bg: "bg-warn/12 ring-warn/30", fill: "bg-warn" },
};

export function VerdictBadge({ verdict, size = "sm" }: { verdict: VerdictKind; size?: "sm" | "md" }) {
  const s = VERDICT_STYLE[verdict];
  return (
    <span className={cx("inline-flex items-center gap-1 rounded-md font-medium ring-1 ring-inset", s.bg, size === "md" ? "px-2 py-1 text-sm" : "px-1.5 py-0.5 text-xs")}>
      <s.icon className={cx(s.text, size === "md" ? "size-4" : "size-3.5")} aria-hidden />
      <span className="text-ink">{s.label}</span>
    </span>
  );
}

/** A policy id; red ring when the call failed on it, amber when it went to review. */
export function PolicyChip({ id, tone, title }: { id: string; tone: "fail" | "review" | "neutral"; title?: string }) {
  const ring = tone === "fail" ? "ring-bad/45 text-ink" : tone === "review" ? "ring-warn/50 text-ink" : "ring-line text-muted";
  return (
    <span title={title} className={cx("inline-flex items-center rounded px-1.5 py-px font-mono text-[11px] font-medium ring-1 ring-inset", ring)}>
      {tone === "review" && <span className="sr-only">review: </span>}
      {id}
      {tone === "review" && <span aria-hidden className="ml-0.5 text-warn">?</span>}
    </span>
  );
}

export function IconButton({ label, children, className, ...rest }: ComponentPropsWithRef<"button"> & { label: string }) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx(
        "inline-flex size-8 cursor-pointer items-center justify-center rounded-md text-muted transition-colors duration-150 hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-accent",
        className,
      )}
      {...rest}
    >
      {children}
    </button>
  );
}

export function Swatch({ className }: { className: string }) {
  return <span aria-hidden className={cx("inline-block size-2.5 rounded-sm", className)} />;
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="px-4 py-10 text-center text-sm text-faint">{children}</div>;
}
