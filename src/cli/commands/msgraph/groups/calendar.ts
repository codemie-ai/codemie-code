/**
 * Group `calendar`: `events`, `event`, `availability`, and the two writes `create` and `respond`, which go through the
 * write gate. Every request asks Graph for UTC times; the text form prints them in the local zone with an offset
 * label (`2026-11-20 12:00 (UTC+3)`) and all-day events by date, as `msgraph.js` did.
 */

import type { Command } from 'commander';
import { ensureScopes, type ScopeNeed } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError, invalidInput } from '../errors.js';
import { createGraphClient, type GraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  declareCommand,
  emitList,
  pageTokenFor,
  parseFields,
  processSink,
  registerShaper,
  resolveListFlags,
  resolveListTarget,
  runAction,
  toUtcIso,
  writeJson,
  type OutputSink,
  type Shaped,
} from '../output.js';
import { parseRecipients, runWrite } from '../write.js';

/** What a test replaces; production passes none. */
export interface CalendarGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

const READ_NEEDS: readonly ScopeNeed[] = [['Calendars.Read', 'Calendars.ReadWrite']];
const WRITE_NEEDS: readonly ScopeNeed[] = ['Calendars.ReadWrite'];
const DAY_MS = 86_400_000;
const DEFAULT_WINDOW_DAYS = 7;
const AVAILABILITY_CAP = 500;
const TEXT_BODY: Readonly<Record<string, string>> = { Prefer: 'outlook.body-content-type="text"' };

interface GraphTime {
  dateTime?: string;
  timeZone?: string;
}

interface RawEvent {
  id?: string;
  subject?: string | null;
  start?: GraphTime;
  end?: GraphTime;
  isAllDay?: boolean;
  location?: { displayName?: string };
  organizer?: { emailAddress?: { name?: string; address?: string } };
  isCancelled?: boolean;
  isOnlineMeeting?: boolean;
  onlineMeeting?: { joinUrl?: string } | null;
  showAs?: string;
  responseStatus?: { response?: string };
  attendees?: Array<{ emailAddress?: { name?: string; address?: string }; status?: { response?: string } }>;
  body?: { content?: string };
  webLink?: string;
}

const EVENT_FIELDS = ['id', 'subject', 'start', 'end', 'allDay', 'organizer', 'attendees', 'location', 'online', 'response', 'cancelled', 'url'] as const;

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `2026-11-20 12:00 (UTC+3)`; the label is `UTC` at offset zero and carries minutes only when there are some. */
function fmtZoned(date: Date): string {
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  const minutes = abs % 60;
  const label = offset === 0 ? 'UTC' : `UTC${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes ? `:${pad2(minutes)}` : ''}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())} (${label})`;
}

function fmtCalDt(value: string | null, allDay: boolean): string {
  if (!value) return 'N/A';
  if (allDay) return `${value} (all day)`;
  if (/Z$/.test(value)) return fmtZoned(new Date(value));
  return value;
}

function fmtRange(item: Shaped): string {
  const allDay = item.allDay === true;
  const start = fmtCalDt(item.start as string | null, allDay);
  const end = fmtCalDt(item.end as string | null, allDay);
  return start === end ? start : `${start} — ${end}`;
}

/** An all-day end is next-day midnight (exclusive) in Graph; the shape and the text show the last day. */
function lastDay(dateTime: string): string {
  const last = new Date(`${dateTime.slice(0, 10)}T00:00:00Z`);
  last.setUTCDate(last.getUTCDate() - 1);
  return last.toISOString().slice(0, 10);
}

/** UTC ISO when Graph's value converts; otherwise the raw value with its zone name, never a guess. */
function edge(time: GraphTime | undefined, allDay: boolean, which: 'start' | 'end'): string | null {
  if (!time?.dateTime) return null;
  if (allDay) return which === 'end' ? lastDay(time.dateTime) : time.dateTime.slice(0, 10);
  return toUtcIso(time) ?? `${time.dateTime.slice(0, 16).replace('T', ' ')}${time.timeZone ? ` (${time.timeZone})` : ''}`;
}

function person(a: { name?: string; address?: string } | undefined): { name: string | null; email: string | null } | null {
  if (!a?.address && !a?.name) return null;
  return { name: a.name ?? null, email: a.address ?? null };
}

function shapeEvent(raw: RawEvent): Shaped {
  const allDay = raw.isAllDay === true;
  return {
    id: raw.id ?? null,
    subject: raw.subject ?? null,
    start: edge(raw.start, allDay, 'start'),
    end: edge(raw.end, allDay, 'end'),
    allDay,
    organizer: person(raw.organizer?.emailAddress),
    attendees: raw.attendees
      ? raw.attendees.map((a) => ({ name: a.emailAddress?.name ?? null, email: a.emailAddress?.address ?? null, response: a.status?.response ?? null }))
      : null,
    location: raw.location?.displayName || null,
    online: raw.onlineMeeting?.joinUrl ? { joinUrl: raw.onlineMeeting.joinUrl } : raw.isOnlineMeeting === true ? { joinUrl: null } : null,
    response: raw.responseStatus?.response ?? null,
    cancelled: raw.isCancelled ?? false,
    url: raw.webLink ?? null,
  };
}

registerShaper('event', {
  fields: EVENT_FIELDS,
  shape: (raw) => shapeEvent(raw as RawEvent),
  line(item) {
    const organizer = (item.organizer as { name: string | null; email: string | null } | null)?.name ?? (item.organizer as { email: string | null } | null)?.email ?? '';
    const where = item.location ? `  @ ${String(item.location)}` : '';
    return `${String(item.id)}  ${fmtRange(item)}  ${item.online ? '[online] ' : ''}${String(item.subject ?? '(no title)')}  (${organizer})${where}`;
  },
});
declareCommand({ command: 'calendar events', shaper: 'event', defaultLimit: 20, hardCap: 500, scopes: READ_NEEDS });

const LIST_SELECT = 'id,subject,start,end,location,organizer,isOnlineMeeting,onlineMeeting,isAllDay,isCancelled,showAs,responseStatus,webLink';
const READ_SELECT = `${LIST_SELECT},attendees,body`;

/** A date (`2026-12-20`) or date and time (`2026-12-20T09:00[:00][Z|+hh:mm]`); with no zone the value is UTC. */
function parseInstant(value: string, flag: string): { date: Date; dateOnly: boolean } {
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
  const dateTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/.test(value);
  if (!dateOnly && !dateTime) throw invalidInput(`${flag} must be a date (YYYY-MM-DD) or a date and time (YYYY-MM-DDTHH:MM).`);
  const text = dateOnly ? `${value}T00:00:00Z` : /(Z|[+-]\d{2}:\d{2})$/.test(value) ? value : `${value}Z`;
  const date = new Date(text);
  if (Number.isNaN(date.getTime())) throw invalidInput(`${flag} is not a real date.`);
  return { date, dateOnly };
}

interface WindowFlags {
  from?: string;
  to?: string;
  days?: string;
}

/** `--days n` from now, or `--from`/`--to`; a bare `--to` date includes that whole day. Default: the next 7 days. */
function resolveWindow(flags: WindowFlags, now: Date): { start: Date; end: Date } {
  if (flags.days !== undefined && (flags.from !== undefined || flags.to !== undefined)) throw invalidInput('--days cannot be combined with --from or --to.');
  let start = now;
  let end = new Date(now.getTime() + DEFAULT_WINDOW_DAYS * DAY_MS);
  if (flags.days !== undefined) {
    if (!/^\d+$/.test(flags.days) || Number.parseInt(flags.days, 10) < 1) throw invalidInput('--days must be a positive whole number.');
    end = new Date(now.getTime() + Number.parseInt(flags.days, 10) * DAY_MS);
  }
  if (flags.from !== undefined) {
    start = parseInstant(flags.from, '--from').date;
    end = new Date(start.getTime() + DEFAULT_WINDOW_DAYS * DAY_MS);
  }
  if (flags.to !== undefined) {
    const parsed = parseInstant(flags.to, '--to');
    end = parsed.dateOnly ? new Date(parsed.date.getTime() + DAY_MS) : parsed.date;
  }
  if (end.getTime() <= start.getTime()) throw invalidInput('The end of the window must be after its start.');
  return { start, end };
}

function viewQuery(start: Date, end: Date, top: number, select: string): Record<string, string> {
  return { startDateTime: start.toISOString(), endDateTime: end.toISOString(), $top: String(Math.min(top, 100)), $select: select, $orderby: 'start/dateTime' };
}

function organizerText(value: unknown): string {
  const o = value as { name: string | null; email: string | null } | null;
  if (!o) return '';
  return o.name && o.email ? `${o.name} <${o.email}>` : (o.name ?? o.email ?? '');
}

function eventText(item: Shaped, body?: string | null): string {
  const lines = [
    `Subject  : ${String(item.subject ?? '(no title)')}`,
    `When     : ${fmtRange(item)}`,
    `Organizer: ${organizerText(item.organizer)}`,
    `Where    : ${String(item.location ?? '')}`,
  ];
  const joinUrl = (item.online as { joinUrl: string | null } | null)?.joinUrl;
  if (joinUrl) lines.push(`Join     : ${joinUrl}`);
  if (item.response) lines.push(`Response : ${String(item.response)}`);
  const attendees = (item.attendees as Array<{ name: string | null; email: string | null; response: string | null }> | null) ?? [];
  if (attendees.length > 0) {
    lines.push('Attendees:');
    for (const a of attendees) lines.push(`  ${a.name ?? ''} <${a.email ?? ''}>  ${a.response ?? ''}`);
  }
  if (body) lines.push('', body);
  return lines.join('\n');
}

function pickFields(item: Shaped, fields: string[] | undefined): Shaped {
  return fields ? Object.fromEntries(Object.entries(item).filter(([key]) => fields.includes(key))) : item;
}

interface Runtime {
  env: MsgraphEnv;
  tokens: TokenSource;
  client: GraphClient;
}

function runtimeOf(deps: CalendarGroupDeps): Runtime {
  const env = deps.env ?? getMsgraphEnv();
  const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
  return { env, tokens, client: createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {}) };
}

const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/;
const RESPONSES: Readonly<Record<string, string>> = { accept: 'accept', tentative: 'tentativelyAccept', decline: 'decline' };

interface CreateFlags {
  subject?: string;
  title?: string;
  start?: string;
  end?: string;
  timezone?: string;
  location?: string;
  body?: string;
  attendees?: string[];
  yes?: boolean;
  json?: boolean;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

export function registerCalendarGroup(parent: Command, deps: CalendarGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const calendar = parent.command('calendar').description('Read and answer calendar events, create events, check availability');

  addListFlags(calendar.command('events').description('List events in a window (default the next 7 days, 20 events, at most 500)'))
    .option('--from <date>', 'Window start: YYYY-MM-DD or YYYY-MM-DDTHH:MM (UTC when no zone is given)')
    .option('--to <date>', 'Window end (a bare date includes that whole day)')
    .option('--days <n>', 'Window of n days from now')
    .action(async (raw: WindowFlags & { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('calendar events', raw);
        const window = flags.page === undefined ? resolveWindow(raw, new Date()) : undefined;
        const { env, tokens, client } = runtimeOf(deps);
        ensureScopes(await tokens.getToken(), READ_NEEDS);
        const first = (): URL => buildTarget(env, '/me/calendarView', viewQuery(window!.start, window!.end, flags.limit, LIST_SELECT));
        const result = await client.page<RawEvent>(resolveListTarget(env, 'calendar events', flags.page, first), { limit: flags.limit });
        emitList({ command: 'calendar events', items: result.items, flags, total: result.total, nextToken: result.nextLink ? pageTokenFor('calendar events', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );

  addOutputFlags(calendar.command('event <id>').description('Show one event with attendees and a text body')).action(async (id: string, raw: { json?: boolean; fields?: string }) =>
    runAction(raw.json === true, async () => {
      const fields = parseFields('event', raw.fields);
      const { env, tokens, client } = runtimeOf(deps);
      ensureScopes(await tokens.getToken(), READ_NEEDS);
      const event = await client.getJson<RawEvent>(buildTarget(env, `/me/events/${encodeSegment(id)}`, { $select: READ_SELECT }), TEXT_BODY);
      const shaped = shapeEvent(event);
      if (raw.json) writeJson(sink, pickFields(shaped, fields));
      else sink.writeOut(`${eventText(shaped, event.body?.content)}\n`);
    }, sink)
  );

  calendar
    .command('availability')
    .description('Busy slots in a window (default: now until the end of today)')
    .option('--start <time>', 'Window start: YYYY-MM-DD or YYYY-MM-DDTHH:MM (UTC when no zone is given)')
    .option('--end <time>', 'Window end')
    .option('--json', 'Print the stable JSON shape')
    .action(async (raw: { start?: string; end?: string; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const now = new Date();
        const start = raw.start !== undefined ? parseInstant(raw.start, '--start').date : now;
        const endOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59);
        const end = raw.end !== undefined ? parseInstant(raw.end, '--end').date : endOfToday;
        if (end.getTime() <= start.getTime()) throw invalidInput('The end of the window must be after its start.');
        const { env, tokens, client } = runtimeOf(deps);
        ensureScopes(await tokens.getToken(), READ_NEEDS);
        const result = await client.page<RawEvent>(buildTarget(env, '/me/calendarView', viewQuery(start, end, AVAILABILITY_CAP, 'subject,start,end,showAs,isAllDay')), { limit: AVAILABILITY_CAP });
        const busy = result.items.map(shapeEvent);
        const window = { start: start.toISOString(), end: end.toISOString() };
        if (raw.json) {
          writeJson(sink, { ...window, free: busy.length === 0, busy: busy.map((b, i) => ({ ...pickFields(b, ['subject', 'start', 'end', 'allDay']), showAs: result.items[i]?.showAs ?? null })), ...(result.more ? { truncated: true } : {}) });
          return;
        }
        if (busy.length === 0) {
          sink.writeOut(`You're free between ${window.start.slice(0, 16)} and ${window.end.slice(0, 16)} (UTC).\n`);
          return;
        }
        sink.writeOut(`Busy slots (${busy.length} events):\n`);
        for (const b of busy) sink.writeOut(`  ${fmtRange(b)}: ${String(b.subject ?? '(no title)')}\n`);
      }, sink)
    );

  calendar
    .command('create')
    .description('Create an event (a dry run unless --yes)')
    .option('--title <text>', 'Event title')
    .option('--subject <text>', 'Event title (alias of --title)')
    .option('--start <time>', 'Start, YYYY-MM-DDTHH:MM')
    .option('--end <time>', 'End, YYYY-MM-DDTHH:MM')
    .option('--timezone <name>', 'Time zone of --start and --end (default UTC)')
    .option('--location <text>', 'Location')
    .option('--body <text>', 'Plain-text description')
    .option('--attendees <emails>', 'Required attendees, comma separated (repeatable)', collect)
    .option('--yes', 'Create the event; without it only the dry run prints')
    .option('--json', 'Report an error as a JSON document on stdout')
    .action(async (flags: CreateFlags) =>
      runAction(flags.json === true, async () => {
        const title = (flags.title ?? flags.subject)?.trim();
        if (!title) throw invalidInput('--title is required.');
        for (const [name, value] of [['--start', flags.start], ['--end', flags.end]] as const) {
          if (!value || !LOCAL_TIME.test(value)) throw invalidInput(`${name} is required, as YYYY-MM-DDTHH:MM.`);
        }
        const timezone = flags.timezone ?? 'UTC';
        if (!/^[A-Za-z0-9_+\-/ .]{1,80}$/.test(timezone)) throw invalidInput('--timezone is not a valid zone name.');
        const attendees = parseRecipients(flags.attendees, '--attendees');
        const payload: Record<string, unknown> = {
          subject: title,
          start: { dateTime: flags.start, timeZone: timezone },
          end: { dateTime: flags.end, timeZone: timezone },
          ...(flags.location ? { location: { displayName: flags.location } } : {}),
          ...(flags.body ? { body: { contentType: 'Text', content: flags.body } } : {}),
          ...(attendees.length > 0 ? { attendees: attendees.map((address) => ({ emailAddress: { address }, type: 'required' })) } : {}),
        };
        const { env, tokens, client } = runtimeOf(deps);
        await runWrite({
          env,
          yes: flags.yes === true,
          sink,
          validate: async () => ensureScopes(await tokens.getToken(), WRITE_NEEDS),
          would: () => ({ subject: title, start: flags.start, end: flags.end, timezone, location: flags.location ?? null, attendees, body: flags.body ?? null }),
          perform: async () => {
            const created = (await client.send({ method: 'POST', url: buildTarget(env, '/me/events'), body: { kind: 'json', value: payload } })).data as RawEvent | undefined;
            if (!created?.id) throw new MsgraphError('graph_error', 'Graph did not return the event that was created.');
            return { id: created.id, subject: created.subject ?? title, url: created.webLink ?? null };
          },
        });
      }, sink)
    );

  calendar
    .command('respond <id> <answer>')
    .description('Answer an invite: accept, tentative or decline (a dry run unless --yes)')
    .option('--comment <text>', 'A note sent with the answer')
    .option('--yes', 'Send the answer; without it only the dry run prints')
    .option('--json', 'Report an error as a JSON document on stdout')
    .action(async (id: string, answer: string, flags: { comment?: string; yes?: boolean; json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const action = Object.hasOwn(RESPONSES, answer) ? RESPONSES[answer] : undefined;
        if (action === undefined) throw invalidInput(`The answer must be accept, tentative or decline, not "${answer.slice(0, 40)}".`);
        const { env, tokens, client } = runtimeOf(deps);
        await runWrite({
          env,
          yes: flags.yes === true,
          sink,
          validate: async () => ensureScopes(await tokens.getToken(), WRITE_NEEDS),
          would: () => ({ event: id, response: answer, comment: flags.comment ?? null }),
          perform: async () => {
            await client.send({
              method: 'POST',
              url: buildTarget(env, `/me/events/${encodeSegment(id)}/${action}`),
              body: { kind: 'json', value: { sendResponse: true, ...(flags.comment ? { comment: flags.comment } : {}) } },
            });
            return { event: id, response: answer };
          },
        });
      }, sink)
    );
}
