/**
 * Dates and times of the `codemie msgraph` family: parsing what a user types (strictly, so `2026-02-30` is an error
 * and never silently March 2nd), Graph times as ISO-8601 UTC for `--json`, and local times with a zone label for text.
 */

import { invalidInput } from './errors.js';

export const DAY_MS = 86_400_000;

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(\.\d{1,9})?)?(Z|[+-](?:0\d|1[0-4]):[0-5]\d)?$/;
const WALL_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/;

/** Whether the numbers name a real calendar day and clock time; `Date` would roll an impossible one over. */
function isRealDateTime(year: number, month: number, day: number, hour = 0, minute = 0, second = 0): boolean {
  if (month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = new Date(Date.UTC(year, month, 0)).getUTCDate();
  return day <= daysInMonth && hour <= 23 && minute <= 59 && second <= 59;
}

const num = (value: string | undefined): number => (value === undefined ? 0 : Number.parseInt(value, 10));

export interface Instant {
  date: Date;
  /** The value was a bare date (`YYYY-MM-DD`). */
  dateOnly: boolean;
}

/**
 * A date (`2026-12-20`, read as midnight UTC) or a date and time (`2026-12-20T09:00[:00][Z|±hh:mm]`, UTC when no
 * zone is given). Anything else, or a day or time that does not exist, is `invalid_input`.
 */
export function parseInstant(value: string, flag: string): Instant {
  const dateOnly = DATE.exec(value);
  const dateTime = dateOnly ? null : DATE_TIME.exec(value);
  const parts = dateOnly ?? dateTime;
  if (!parts) throw invalidInput(`${flag} must be a date (YYYY-MM-DD) or a date and time (YYYY-MM-DDTHH:MM).`);
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => num(parts[i]));
  if (!isRealDateTime(year, month, day, hour, minute, second)) throw invalidInput(`${flag} is not a real date or time: ${value}.`);
  const text = dateOnly ? `${value}T00:00:00Z` : dateTime?.[8] ? value : `${value}Z`;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw invalidInput(`${flag} is not a real date or time: ${value}.`);
  return { date, dateOnly: dateOnly !== null };
}

/** A whole date, `YYYY-MM-DD`, as midnight UTC. */
export function parseDay(value: string, flag: string): Date {
  if (!DATE.test(value)) throw invalidInput(`${flag} must be a date, YYYY-MM-DD.`);
  return parseInstant(value, flag).date;
}

/**
 * A wall-clock time with no zone, for Graph's `{dateTime, timeZone}` pair (`calendar create`), normalised to
 * `YYYY-MM-DDTHH:MM:SS`. The zone travels separately, so no offset is accepted here.
 */
export function parseWallTime(value: string | undefined, flag: string): string {
  const parts = WALL_TIME.exec(value ?? '');
  if (!parts) throw invalidInput(`${flag} is required, as YYYY-MM-DDTHH:MM.`);
  const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map((i) => num(parts[i]));
  if (!isRealDateTime(year, month, day, hour, minute, second)) throw invalidInput(`${flag} is not a real date or time: ${value}.`);
  return `${parts[1]}-${parts[2]}-${parts[3]}T${parts[4]}:${parts[5]}:${parts[6] ?? '00'}`;
}

/** `--days n`: a positive whole number, or undefined when the flag was not given. */
export function parseDays(raw: string | undefined, flag = '--days'): number | undefined {
  if (raw === undefined) return undefined;
  const text = raw.trim();
  if (!/^\d+$/.test(text) || Number.parseInt(text, 10) < 1) throw invalidInput(`${flag} must be a positive whole number.`);
  return Number.parseInt(text, 10);
}

/** The moment `days` whole days before `now`. */
export function daysAgo(days: number, now: number = Date.now()): Date {
  return new Date(now - days * DAY_MS);
}

/** A Graph time (a string, or `{dateTime, timeZone}`) as ISO-8601 UTC (`…Z`); undefined when absent or unreadable. */
export function toUtcIso(value: string | { dateTime?: string; timeZone?: string } | undefined | null): string | undefined {
  const text = typeof value === 'string' ? value : value?.dateTime;
  if (!text) return undefined;
  const zone = typeof value === 'string' ? 'UTC' : (value?.timeZone ?? 'UTC');
  const zoned = /[zZ]|[+-]\d{2}:?\d{2}$/.test(text) ? text : zone.toUpperCase() === 'UTC' ? `${text}Z` : undefined;
  if (zoned === undefined) return undefined;
  const date = new Date(zoned);
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

/** `YYYY-MM-DD HH:MM <zone>` in the local zone, as the former skill script printed times; `N/A` when there is no value. */
export function fmtLocal(iso: string | undefined | null): string {
  if (!iso) return 'N/A';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso.slice(0, 16).replace('T', ' ');
  const stamp = date.toLocaleString('sv-SE').slice(0, 16);
  const zone = new Intl.DateTimeFormat('en-US', { timeZoneName: 'short' }).formatToParts(date).find((p) => p.type === 'timeZoneName')?.value ?? '';
  return `${stamp} ${zone}`.trim();
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/**
 * `2026-11-20 12:00 (UTC+3)`: the local time with its offset, as the former skill script printed calendar times. The label is
 * `UTC` at offset zero and carries minutes only when there are some; an unreadable value is returned as it is.
 */
export function fmtZoned(value: Date | string | null | undefined): string {
  if (value === null || value === undefined || value === '') return 'N/A';
  const date = typeof value === 'string' ? new Date(value) : value;
  if (Number.isNaN(date.getTime())) return String(value);
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  const minutes = abs % 60;
  const label = offset === 0 ? 'UTC' : `UTC${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes ? `:${pad2(minutes)}` : ''}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())} (${label})`;
}

/** The `YYYY-MM-DD` day of a Graph date or date-time text (its first ten characters). */
export function isoDay(dateTime: string): string {
  return dateTime.slice(0, 10);
}

const MIDNIGHT_UTC = /T00:00:00\.000Z$/;
const DAY_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/** The due rule: a UTC ISO time at midnight is a plain `YYYY-MM-DD` day, any other time stays UTC ISO. */
export function dayIfMidnight(iso: string): string {
  return MIDNIGHT_UTC.test(iso) ? isoDay(iso) : iso;
}

/** A plain day as it is, any other time as the zoned local time. */
export function fmtDayOrZoned(value: string | null): string {
  return value !== null && DAY_ONLY.test(value) ? value : fmtZoned(value);
}
