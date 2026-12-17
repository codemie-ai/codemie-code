const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_DATE_MS = 8.64e15;

/** True when the value has the YYYY-MM-DD shape (valid calendar date or not). */
export function isDateOnly(value: string): boolean {
  return DATE_ONLY.test(value);
}

/**
 * Parse a YYYY-MM-DD filter value in UTC. 'from' = 00:00:00.000Z, 'to' = 23:59:59.999Z (inclusive).
 * Returns null for bad shape or impossible calendar dates (no month rollover).
 */
export function parseDateOnly(value: string, bound: 'from' | 'to'): Date | null {
  if (!isDateOnly(value)) return null;
  const start = new Date(value);
  if (Number.isNaN(start.getTime()) || start.toISOString().slice(0, 10) !== value) return null;
  return bound === 'from' ? start : new Date(start.getTime() + 86_400_000 - 1);
}

/**
 * Parse a filter value: YYYY-MM-DD (UTC, inclusive `to`) or a `YYYY-MM-DDTHH:MM...` timestamp
 * (exact instant; `Date` validates the rest, and a missing timezone means local time).
 * An impossible calendar day (2026-02-30, in a timestamp too) and anything else (e.g. 10/25/2026)
 * return null.
 */
export function parseFilterDate(value: string, bound: 'from' | 'to'): Date | null {
  if (isDateOnly(value)) return parseDateOnly(value, bound);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  if (!parseDateOnly(value.slice(0, 10), 'from')) return null;
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** The error text for a `--from` / `--to` value {@link parseFilterDate} rejects. */
export function invalidFilterDateMessage(edge: 'from' | 'to', value: string): string {
  return `Invalid --${edge} date "${value}" — use YYYY-MM-DD (a UTC day) or an ISO timestamp`;
}

/**
 * Parse duration string (e.g., "7d", "24h") to milliseconds
 */
export function parseDuration(durationStr: string): number | null {
  const match = durationStr.match(/^(\d+)([dhm])$/);
  if (!match) {
    return null;
  }

  const value = parseInt(match[1], 10);
  const unitMs = { d: 24 * 60 * 60 * 1000, h: 60 * 60 * 1000, m: 60 * 1000 }[match[2] as 'd' | 'h' | 'm'];
  const ms = value * unitMs;
  // A start before the earliest Date (8.64e15 ms before the epoch) is an Invalid Date that filters silently.
  return ms <= MAX_DATE_MS ? ms : null;
}

/** The error text for a `--last` value {@link parseDuration} rejects (or that is zero). */
export function invalidDurationMessage(value: string): string {
  return `Invalid --last duration "${value}" — use a number and a unit, e.g. 7d, 24h, 30m`;
}
