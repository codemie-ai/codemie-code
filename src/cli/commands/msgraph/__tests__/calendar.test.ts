/**
 * `calendar events|event|create|respond|availability`: time-zone and all-day labels (AC2), the write gate for
 * `respond` and `create` (AC14, AC16). Graph is a mocked fetch; `TZ` is set so the labels are deterministic.
 * @group unit
 */

import { Command } from 'commander';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import type { OutputSink } from '../output.js';
import { registerCalendarGroup } from '../groups/calendar.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

interface Call {
  method: string;
  path: string;
  search: string;
  body?: unknown;
}

const originalTz = process.env.TZ;

const timed = {
  id: 'ev1',
  subject: 'Planning',
  start: { dateTime: '2026-12-20T09:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-12-20T10:00:00.0000000', timeZone: 'UTC' },
  isAllDay: false,
  location: { displayName: 'Room 1' },
  organizer: { emailAddress: { name: 'Ann', address: 'ann@a.example' } },
  isOnlineMeeting: true,
  onlineMeeting: { joinUrl: 'https://teams.example/j/1' },
  showAs: 'busy',
  responseStatus: { response: 'accepted' },
  webLink: 'https://outlook.example/ev1',
  secretRawField: 'must-not-leak',
};
const allDay = {
  id: 'ev2',
  subject: 'Holiday',
  start: { dateTime: '2026-12-21T00:00:00.0000000', timeZone: 'UTC' },
  end: { dateTime: '2026-12-22T00:00:00.0000000', timeZone: 'UTC' },
  isAllDay: true,
  organizer: { emailAddress: { name: 'Ann', address: 'ann@a.example' } },
};

describe('calendar group', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
    process.env.TZ = 'Asia/Kolkata';
  });
  afterEach(() => {
    process.exitCode = undefined;
  });
  afterAll(() => {
    if (originalTz === undefined) delete process.env.TZ;
    else process.env.TZ = originalTz;
  });

  async function run(args: string[], routes: Record<string, unknown> = {}): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      calls.push({ method: init?.method ?? 'GET', path: url.pathname, search: url.search, body });
      const key = Object.keys(routes).find((k) => url.pathname.endsWith(k));
      if (!key) return new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 404 });
      const reply = routes[key];
      return reply === null ? new Response(null, { status: 202 }) : new Response(JSON.stringify(reply), { status: 200 });
    };
    const program = new Command().exitOverride();
    registerCalendarGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp: 'Calendars.Read Calendars.ReadWrite' }) },
    });
    await program.parseAsync(['msgraph', 'calendar', ...args], { from: 'user' });
    return sink;
  }

  it('labels timed events in the local zone with an offset and all-day events by date', async () => {
    const sink = await run(['events', '--from', '2026-12-20', '--to', '2026-12-22'], { '/me/calendarView': { value: [timed, allDay] } });
    expect(sink.out).toContain('2026-12-20 14:30 (UTC+5:30) — 2026-12-20 15:30 (UTC+5:30)');
    expect(sink.out).toContain('2026-12-21 (all day)');
    expect(sink.out).not.toContain('2026-12-21 (all day) — ');
    expect(calls[0].search).toContain('startDateTime=2026-12-20');
    expect(calls[0].search).toContain('endDateTime=2026-12-23');
  });

  it('uses a UTC label when the zone has no offset', async () => {
    process.env.TZ = 'UTC';
    const sink = await run(['events', '--from', '2026-12-20', '--days', '1'].slice(0, 3), { '/me/calendarView': { value: [timed] } });
    expect(sink.out).toContain('2026-12-20 09:00 (UTC)');
  });

  it('prints the stable JSON shape without raw Graph fields, and rejects --days with --from', async () => {
    const sink = await run(['events', '--days', '3', '--json'], { '/me/calendarView': { value: [timed, allDay] } });
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items[0]).toMatchObject({ id: 'ev1', subject: 'Planning', start: '2026-12-20T09:00:00.000Z', allDay: false, online: { joinUrl: 'https://teams.example/j/1' }, organizer: { name: 'Ann', email: 'ann@a.example' }, cancelled: false });
    expect(doc.items[1]).toMatchObject({ allDay: true, start: '2026-12-21', end: '2026-12-21' });
    expect(JSON.stringify(doc)).not.toContain('secretRawField');

    const bad = await run(['events', '--days', '3', '--from', '2026-12-20']);
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(/--days/);
  });

  it('respond without --yes prints only the dry run and sends nothing (AC14, AC16)', async () => {
    const sink = await run(['respond', 'ev1', 'accept', '--comment', 'See you'], { '/me/events/ev1': timed, '/accept': null });
    const doc = JSON.parse(sink.out) as { sent: boolean; would: Record<string, unknown>; next: string };
    expect(doc.sent).toBe(false);
    // The dry run names the invite, not just its id, so the user sees what they would answer.
    expect(doc.would).toMatchObject({
      event: { id: 'ev1', subject: 'Planning', start: '2026-12-20T09:00:00.000Z', organizer: { name: 'Ann', email: 'ann@a.example' } },
      response: 'accept',
      comment: 'See you',
    });
    expect(calls.map((c) => c.method)).toEqual(['GET']);
    expect(process.exitCode).toBeUndefined();
  });

  it('respond --yes answers the invite', async () => {
    const sink = await run(['respond', 'ev1', 'decline', '--yes'], { '/me/events/ev1/decline': null });
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true, event: 'ev1', response: 'decline' });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ method: 'POST', path: expect.stringContaining('/me/events/ev1/decline') });
    expect(calls[0].body).toMatchObject({ sendResponse: true });
  });

  it('maps tentative to tentativelyAccept and refuses an unknown answer before any request', async () => {
    await run(['respond', 'ev1', 'tentative', '--yes'], { '/tentativelyAccept': null });
    expect(calls[0].path).toContain('/me/events/ev1/tentativelyAccept');
    calls.length = 0;
    const bad = await run(['respond', 'ev1', 'maybe', '--yes']);
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(/accept, tentative or decline/);
    expect(calls).toHaveLength(0);
  });

  it('create without --yes is a dry run; with --yes it posts the event (AC16)', async () => {
    const args = ['create', '--subject', 'Sync', '--start', '2026-12-20T09:00', '--end', '2026-12-20T09:30', '--timezone', 'Europe/Kyiv', '--attendees', 'bob@a.example'];
    const dry = await run(args, { '/me/events': { id: 'new1', subject: 'Sync' } });
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { subject: 'Sync', timezone: 'Europe/Kyiv', attendees: ['bob@a.example'] } });
    expect(calls).toHaveLength(0);

    const done = await run([...args, '--yes'], { '/me/events': { id: 'new1', subject: 'Sync', webLink: 'https://o/new1' } });
    expect(JSON.parse(done.out)).toMatchObject({ sent: true, id: 'new1', subject: 'Sync' });
    expect(calls[0]).toMatchObject({ method: 'POST' });
    expect(calls[0].body).toMatchObject({ subject: 'Sync', start: { dateTime: '2026-12-20T09:00:00', timeZone: 'Europe/Kyiv' }, attendees: [{ emailAddress: { address: 'bob@a.example' }, type: 'required' }] });
  });

  it.each([
    [['--start', '2026-02-30T09:00', '--end', '2026-03-01T09:30'], /--start is not a real date/],
    [['--start', '2026-12-20T24:00', '--end', '2026-12-21T09:30'], /--start is not a real date/],
    [['--start', '2026-12-20T10:00', '--end', '2026-12-20T09:30'], /--end must be after --start/],
  ])('create refuses an impossible or reversed time before any request (CR-020): %j', async (times, message) => {
    const bad = await run(['create', '--subject', 'Sync', ...times, '--yes'], { '/me/events': { id: 'x' } });
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(message);
    expect(calls).toHaveLength(0);
  });

  it('events refuses a day that does not exist instead of rolling it over (CR-020)', async () => {
    const bad = await run(['events', '--from', '2026-02-30']);
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(/--from is not a real date/);
    expect(calls).toHaveLength(0);
  });

  it('availability without a window still has one at 23:59:30 local time (CR-017)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date(2026, 11, 20, 23, 59, 30));
      const sink = await run(['availability', '--json'], { '/me/calendarView': { value: [] } });
      expect(process.exitCode).toBeUndefined();
      const doc = JSON.parse(sink.out) as { start: string; end: string; free: boolean };
      expect(doc.free).toBe(true);
      expect(Date.parse(doc.end)).toBeGreaterThan(Date.parse(doc.start));
      expect(Date.parse(doc.end)).toBe(new Date(2026, 11, 21).getTime());
    } finally {
      vi.useRealTimers();
    }
  });

  it('create refuses a missing or malformed time before any request', async () => {
    const bad = await run(['create', '--subject', 'Sync', '--start', 'tomorrow', '--end', '2026-12-20T09:30', '--yes']);
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(/--start/);
    expect(calls).toHaveLength(0);
  });

  it('availability leaves out events that do not block time: free holds and cancelled meetings', async () => {
    const hold = { ...timed, id: 'h1', subject: 'Holiday', showAs: 'free' };
    const cancelled = { ...timed, id: 'c1', subject: 'Dropped', isCancelled: true, showAs: 'busy' };
    const free = await run(['availability', '--start', '2026-12-20T00:00', '--end', '2026-12-20T23:59', '--json'], { '/me/calendarView': { value: [hold, cancelled] } });
    expect(JSON.parse(free.out)).toMatchObject({ free: true, busy: [] });
    expect(calls[0].search).toContain('isCancelled');

    const busy = await run(['availability', '--start', '2026-12-20T00:00', '--end', '2026-12-20T23:59', '--json'], { '/me/calendarView': { value: [hold, { ...timed, showAs: 'busy' }] } });
    const doc = JSON.parse(busy.out) as { free: boolean; busy: Array<{ subject: string; showAs: string }> };
    expect(doc.free).toBe(false);
    expect(doc.busy).toEqual([expect.objectContaining({ subject: 'Planning', showAs: 'busy' })]);
  });

  it('availability reports busy slots, or that you are free', async () => {
    const busy = await run(['availability', '--start', '2026-12-20T00:00', '--end', '2026-12-20T23:59'], { '/me/calendarView': { value: [timed] } });
    expect(busy.out).toContain('Busy slots (1 events)');
    expect(busy.out).toContain('Planning');
    const free = await run(['availability', '--start', '2026-12-20T00:00', '--end', '2026-12-20T23:59'], { '/me/calendarView': { value: [] } });
    expect(free.out).toContain("You're free between");
  });

  it('respond refuses inherited object keys as the answer (CR-005)', async () => {
    const sink = await run(['respond', 'ev1', 'constructor', '--yes'], {});
    expect(process.exitCode).toBe(1);
    expect(sink.err).toMatch(/accept, tentative or decline/);
    expect(calls).toHaveLength(0);
  });

  it('create takes --title and keeps --subject as an alias (CR-010)', async () => {
    const a = await run(['create', '--title', 'Sync', '--start', '2026-12-20T09:00', '--end', '2026-12-20T10:00'], {});
    expect(JSON.parse(a.out)).toMatchObject({ sent: false, would: { subject: 'Sync' } });
    const b = await run(['create', '--subject', 'Old', '--start', '2026-12-20T09:00', '--end', '2026-12-20T10:00'], {});
    expect(JSON.parse(b.out)).toMatchObject({ would: { subject: 'Old' } });
  });

  it('event <id> shows attendees and a text body', async () => {
    const sink = await run(['event', 'ev1', '--json'], {
      '/me/events/ev1': { ...timed, attendees: [{ emailAddress: { name: 'Bob', address: 'bob@a.example' }, type: 'required', status: { response: 'none' } }], body: { contentType: 'text', content: 'Agenda' } },
    });
    expect(JSON.parse(sink.out)).toMatchObject({ id: 'ev1', attendees: [{ name: 'Bob', email: 'bob@a.example', response: 'none' }] });
  });
});
