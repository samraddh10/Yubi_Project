/** Wall-clock helpers for IANA time zones, built on Intl (no tz library). */

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(tz: string): Intl.DateTimeFormat {
  let f = formatters.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      second: "numeric",
    });
    formatters.set(tz, f);
  }
  return f;
}

/** The wall-clock fields of an instant in a time zone. */
export function wallClock(instantMs: number, tz: string) {
  const fields: Record<string, number> = {};
  for (const part of formatter(tz).formatToParts(instantMs)) {
    if (part.type !== "literal") fields[part.type] = Number(part.value);
  }
  return { y: fields.year!, m: fields.month!, d: fields.day!, h: fields.hour!, min: fields.minute!, s: fields.second! };
}

/** Minutes east of UTC that `tz` is at this instant (e.g. 330 for Asia/Kolkata). */
export function tzOffsetMinutes(instantMs: number, tz: string): number {
  const w = wallClock(instantMs, tz);
  const asUtc = Date.UTC(w.y, w.m - 1, w.d, w.h, w.min, w.s);
  return Math.round((asUtc - Math.floor(instantMs / 1000) * 1000) / 60000);
}

/** The instant at which the wall clock in `tz` reads y-m-d h:min. */
export function zonedTimeToInstant(y: number, m: number, d: number, h: number, min: number, tz: string): number {
  const wall = Date.UTC(y, m - 1, d, h, min);
  let guess = wall;
  for (let k = 0; k < 3; k++) guess = wall - tzOffsetMinutes(guess, tz) * 60000;
  return guess;
}

/** ISO 8601 with a fixed offset, e.g. "2026-11-05T21:30:07+05:30". */
export function formatWithOffset(instantMs: number, offsetMinutes: number): string {
  const local = new Date(instantMs + offsetMinutes * 60000).toISOString().slice(0, 19);
  const sign = offsetMinutes < 0 ? "-" : "+";
  const abs = Math.abs(offsetMinutes);
  return `${local}${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}:${String(abs % 60).padStart(2, "0")}`;
}

/** Minutes since local midnight, 0..1439. */
export function localMinuteOfDay(instantMs: number, tz: string): number {
  const w = wallClock(instantMs, tz);
  return w.h * 60 + w.min;
}
