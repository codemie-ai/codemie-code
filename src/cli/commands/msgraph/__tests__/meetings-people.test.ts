/**
 * `meetings list|transcript|insights` and `people find|org`: transcript text and VTT, `--out` onto an existing file
 * (AC33), the insights v1.0 to beta fallback, an external organiser or a missing scope named (AC15). Graph is a
 * mocked fetch.
 * @group unit
 */

import { lstat, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { fmtZoned } from '../time.js';
import type { OutputSink } from '../output.js';
import { registerMeetingsGroup } from '../groups/meetings.js';
import { registerPeopleGroup } from '../groups/people.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

interface Call {
  method: string;
  path: string;
  search: string;
  accept: string | null;
}

type Reply = { status?: number; json?: unknown; text?: string };

const SCOPES = 'User.Read People.Read Contacts.Read Calendars.Read OnlineMeetings.Read OnlineMeetingTranscript.Read.All OnlineMeetingAiInsight.Read.All';

describe('meetings and people groups', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: Call[];
  let dir: string;

  beforeEach(async () => {
    calls = [];
    process.exitCode = undefined;
    dir = await realpath(await mkdtemp(join(tmpdir(), 'msgraph-meet-')));
    // `--out` must stay inside the working directory: the temp folder plays it.
    vi.spyOn(process, 'cwd').mockReturnValue(dir);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    process.exitCode = undefined;
    await rm(dir, { recursive: true, force: true });
  });

  /** `routes` keys are `<pathname suffix>`; the longest matching suffix wins. */
  async function run(group: 'meetings' | 'people', args: string[], routes: Record<string, Reply>, scp = SCOPES): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const headers = new Headers(init?.headers);
      calls.push({ method: init?.method ?? 'GET', path: url.pathname, search: url.search, accept: headers.get('accept') });
      const key = Object.keys(routes)
        .filter((k) => url.pathname.endsWith(k))
        .sort((a, b) => b.length - a.length)[0];
      if (!key) return new Response(JSON.stringify({ error: { message: 'nope' } }), { status: 404 });
      const reply = routes[key];
      return reply.text !== undefined ? new Response(reply.text, { status: reply.status ?? 200 }) : new Response(JSON.stringify(reply.json ?? {}), { status: reply.status ?? 200 });
    };
    const program = new Command().exitOverride();
    const parent = program.command('msgraph');
    const deps = { env, sink, fetch: fetchMock as unknown as typeof fetch, tokens: { getToken: async () => makeJwt({ scp, upn: 'me@a.example' }) } };
    if (group === 'meetings') registerMeetingsGroup(parent, deps);
    else registerPeopleGroup(parent, deps);
    await program.parseAsync(['msgraph', group, ...args], { from: 'user' });
    return sink;
  }

  const JOIN = 'https://teams.example/l/meetup-join/abc';
  const transcriptRoutes: Record<string, Reply> = {
    '/me/onlineMeetings': { json: { value: [{ id: 'mid1' }] } },
    '/me/onlineMeetings/mid1/transcripts': { json: { value: [{ id: 'old', createdDateTime: '2026-12-01T10:00:00Z' }, { id: 't1', createdDateTime: '2026-12-02T10:00:00Z' }] } },
    '/me/onlineMeetings/mid1/transcripts/t1/content': { text: 'Ann: hello\nBob: hi' },
  };

  describe('meetings transcript', () => {
    it('prints the newest transcript as plain text for a join URL', async () => {
      const sink = await run('meetings', ['transcript', JOIN], transcriptRoutes);
      expect(sink.out).toBe('Ann: hello\nBob: hi\n');
      const filter = calls.find((c) => c.path.endsWith('/me/onlineMeetings'));
      expect(decodeURIComponent((filter?.search ?? '').replaceAll('+', ' '))).toContain(`joinWebUrl eq '${JOIN}'`);
      expect(calls.at(-1)?.accept).toContain('text/plain');
    });

    it('asks for VTT with --vtt', async () => {
      await run('meetings', ['transcript', JOIN, '--vtt'], { ...transcriptRoutes, '/me/onlineMeetings/mid1/transcripts/t1/content': { text: 'WEBVTT\n\n00:00 Ann: hello' } });
      expect(calls.at(-1)?.accept).toContain('text/vtt');
    });

    it('accepts a meeting id and an event id', async () => {
      const byMeeting = await run('meetings', ['transcript', 'mid1'], { ...transcriptRoutes, '/me/onlineMeetings/mid1': { json: { id: 'mid1' } } });
      expect(byMeeting.out).toContain('Ann: hello');
      calls.length = 0;
      const byEvent = await run('meetings', ['transcript', 'EVID'], {
        ...transcriptRoutes,
        '/me/events/EVID': { json: { isOnlineMeeting: true, onlineMeeting: { joinUrl: JOIN }, organizer: { emailAddress: { address: 'me@a.example' } } } },
      });
      expect(byEvent.out).toContain('Ann: hello');
    });

    it('writes --out to a new file, refuses an existing one without --force, overwrites with --force (AC33)', async () => {
      const file = join(dir, 't.txt');
      await run('meetings', ['transcript', JOIN, '--out', file], transcriptRoutes);
      expect(await readFile(file, 'utf8')).toBe('Ann: hello\nBob: hi');

      await writeFile(file, 'keep me');
      calls.length = 0;
      const refused = await run('meetings', ['transcript', JOIN, '--out', file], transcriptRoutes);
      expect(process.exitCode).toBe(1);
      expect(refused.err).toMatch(/already exists/);
      expect(await readFile(file, 'utf8')).toBe('keep me');
      expect(calls).toHaveLength(0);

      process.exitCode = undefined;
      await run('meetings', ['transcript', JOIN, '--out', file, '--force'], transcriptRoutes);
      expect(await readFile(file, 'utf8')).toBe('Ann: hello\nBob: hi');
    });

    it('refuses an --out path outside the working directory before any request', async () => {
      const outside = await realpath(await mkdtemp(join(tmpdir(), 'msgraph-outside-')));
      try {
        for (const out of [join(outside, 't.txt'), '../t.txt']) {
          process.exitCode = undefined;
          calls.length = 0;
          const sink = await run('meetings', ['transcript', JOIN, '--out', out, '--force'], transcriptRoutes);
          expect(process.exitCode).toBe(1);
          expect(sink.err).toMatch(/outside the working directory/);
          expect(calls).toHaveLength(0);
        }
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('with --force replaces a link at the --out path instead of writing through it', async () => {
      const outside = await realpath(await mkdtemp(join(tmpdir(), 'msgraph-outside-')));
      try {
        const victim = join(outside, 'victim.txt');
        await writeFile(victim, 'untouched');
        await symlink(victim, join(dir, 'link.txt'));
        await run('meetings', ['transcript', JOIN, '--out', 'link.txt', '--force'], transcriptRoutes);
        expect(await readFile(victim, 'utf8')).toBe('untouched');
        expect((await lstat(join(dir, 'link.txt'))).isSymbolicLink()).toBe(false);
        expect(await readFile(join(dir, 'link.txt'), 'utf8')).toBe('Ann: hello\nBob: hi');
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    });

    it('prints a JSON document with --json, printed or saved', async () => {
      const printed = await run('meetings', ['transcript', JOIN, '--json'], transcriptRoutes);
      expect(JSON.parse(printed.out)).toEqual({ meeting: 'mid1', transcript: 't1', created_at: '2026-12-02T10:00:00.000Z', format: 'text', text: 'Ann: hello\nBob: hi' });
      const saved = await run('meetings', ['transcript', JOIN, '--json', '--vtt', '--out', 't.vtt'], transcriptRoutes);
      expect(JSON.parse(saved.out)).toEqual({ meeting: 'mid1', transcript: 't1', created_at: '2026-12-02T10:00:00.000Z', format: 'vtt', saved_to: join(dir, 't.vtt'), bytes: 18 });
    });

    it('explains that only the organiser gets the transcript when a join link matches none of your meetings', async () => {
      const sink = await run('meetings', ['transcript', JOIN], { '/me/onlineMeetings': { json: { value: [] } } });
      expect(process.exitCode).toBe(1);
      expect(sink.err).toMatch(/only to its organiser/);
      expect(sink.err).toMatch(/ask them to share/);
    });

    it('names an external organiser when the meeting cannot be resolved (AC15)', async () => {
      const sink = await run('meetings', ['transcript', 'EVID'], {
        '/me/events/EVID': { json: { isOnlineMeeting: true, onlineMeeting: { joinUrl: JOIN }, organizer: { emailAddress: { name: 'Eve', address: 'eve@other.example' } } } },
        '/me/onlineMeetings': { json: { value: [] } },
      });
      expect(process.exitCode).toBe(1);
      expect(sink.err).toContain('eve@other.example');
      expect(sink.err).toMatch(/outside your organi[sz]ation/);
    });

    it('names the missing scope (AC15)', async () => {
      const sink = await run('meetings', ['transcript', JOIN], transcriptRoutes, 'User.Read OnlineMeetings.Read');
      expect(process.exitCode).toBe(2);
      expect(sink.err).toContain('OnlineMeetingTranscript.Read.All');
      expect(calls).toHaveLength(0);
    });

    it('says so when the meeting has no transcript', async () => {
      const sink = await run('meetings', ['transcript', JOIN], { ...transcriptRoutes, '/me/onlineMeetings/mid1/transcripts': { json: { value: [] } } });
      expect(process.exitCode).toBe(1);
      expect(sink.err).toMatch(/no transcript/i);
    });
  });

  describe('meetings insights', () => {
    const base = {
      '/me': { json: { id: 'oid1' } },
      '/me/onlineMeetings': { json: { value: [{ id: 'mid1' }] } },
    };
    const insight = { id: 'ai1', createdDateTime: '2026-12-02T11:00:00Z', meetingNotes: [{ title: 'Budget', text: 'Agreed', subpoints: [{ title: 'Q1', text: 'up' }] }], actionItems: [{ title: 'Send deck', ownerDisplayName: 'Ann' }] };

    it('uses v1.0 when it answers', async () => {
      const sink = await run('meetings', ['insights', JOIN, '--json'], {
        ...base,
        '/v1.0/copilot/users/oid1/onlineMeetings/mid1/aiInsights': { json: { value: [{ id: 'ai1' }] } },
        '/v1.0/copilot/users/oid1/onlineMeetings/mid1/aiInsights/ai1': { json: insight },
      });
      expect(calls.some((c) => c.path.startsWith('/beta'))).toBe(false);
      expect(JSON.parse(sink.out)).toMatchObject({ items: [{ id: 'ai1', notes: [{ title: 'Budget' }], actions: [{ title: 'Send deck', owner: 'Ann' }] }] });
    });

    it('falls back to beta on a 404', async () => {
      const sink = await run('meetings', ['insights', JOIN], {
        ...base,
        '/beta/copilot/users/oid1/onlineMeetings/mid1/aiInsights': { json: { value: [{ id: 'ai1' }] } },
        '/beta/copilot/users/oid1/onlineMeetings/mid1/aiInsights/ai1': { json: insight },
      });
      expect(calls.some((c) => c.path.startsWith('/beta'))).toBe(true);
      expect(sink.out).toContain('Budget');
      expect(sink.out).toContain('Send deck');
      expect(sink.out).toContain('(owner: Ann)');
    });

    it('names the Copilot licence on a 403', async () => {
      const sink = await run('meetings', ['insights', JOIN], { ...base, '/aiInsights': { status: 403, json: { error: { message: 'no' } } } });
      expect(process.exitCode).toBe(1);
      expect(sink.err).toMatch(/Copilot/);
    });
  });

  describe('meetings list', () => {
    it('lists only online meetings', async () => {
      const sink = await run('meetings', ['list', '--from', '2026-12-01', '--to', '2026-12-08', '--json'], {
        '/me/calendarView': {
          json: {
            value: [
              { id: 'e1', subject: 'Standup', start: { dateTime: '2026-12-02T09:00:00', timeZone: 'UTC' }, end: { dateTime: '2026-12-02T09:15:00', timeZone: 'UTC' }, isOnlineMeeting: true, onlineMeeting: { joinUrl: JOIN }, organizer: { emailAddress: { address: 'ann@a.example' } } },
              { id: 'e2', subject: 'Lunch', start: { dateTime: '2026-12-02T12:00:00', timeZone: 'UTC' }, end: { dateTime: '2026-12-02T13:00:00', timeZone: 'UTC' }, isOnlineMeeting: false },
            ],
          },
        },
      });
      const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
      expect(doc.items).toHaveLength(1);
      expect(doc.items[0]).toMatchObject({ id: 'e1', subject: 'Standup', join_url: JOIN, start: '2026-12-02T09:00:00.000Z' });
    });

    it('meetings list prints the start as local time with a (UTC±h) label', async () => {
      const sink = await run('meetings', ['list', '--from', '2026-12-01', '--to', '2026-12-08'], {
        '/me/calendarView': {
          json: {
            value: [
              { id: 'e1', subject: 'Sprint review', start: { dateTime: '2026-11-23T08:30:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2026-11-23T09:30:00.0000000', timeZone: 'UTC' }, isOnlineMeeting: true, onlineMeeting: { joinUrl: JOIN } },
            ],
          },
        },
      });
      const line = sink.out.split('\n').find((l) => l.includes('Sprint review'));
      expect(line).toBeDefined();
      expect(line).toContain(fmtZoned('2026-11-23T08:30:00.000Z'));
      expect(line).toMatch(/\(UTC(?:[+-]\d+(?::\d{2})?)?\)/);
    });
  });

  describe('people', () => {
    it('find clamps --limit to 25 and shapes a person', async () => {
      const sink = await run('people', ['find', 'ann', '--limit', '99', '--json'], {
        '/me/people': { json: { value: [{ displayName: 'Ann A', scoredEmailAddresses: [{ address: 'ann@a.example' }], jobTitle: 'Dev', companyName: 'A', secretRaw: 'x' }] } },
      });
      expect(calls[0].search).toContain('%24top=25');
      expect(decodeURIComponent(calls[0].search)).toContain('$search="ann"');
      const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
      expect(doc.items[0]).toMatchObject({ name: 'Ann A', emails: ['ann@a.example'], title: 'Dev', company: 'A' });
      expect(JSON.stringify(doc)).not.toContain('secretRaw');
    });

    it('find defaults to 8 and --contacts reads contacts', async () => {
      const sink = await run('people', ['find', 'bob', '--contacts'], {
        '/me/contacts': { json: { value: [{ displayName: 'Bob B', emailAddresses: [{ address: 'bob@b.example' }], jobTitle: 'PM' }] } },
      });
      expect(calls[0].path).toContain('/me/contacts');
      expect(calls[0].search).toContain('%24top=8');
      expect(sink.out).toContain('Bob B');
      expect(sink.out).toContain('bob@b.example');
    });

    it('org --manager and --reports', async () => {
      const mgr = await run('people', ['org', '--manager'], { '/me/manager': { json: { displayName: 'Mia', mail: 'mia@a.example', jobTitle: 'Lead' } } });
      expect(mgr.out).toContain('Manager: Mia <mia@a.example>');
      const none = await run('people', ['org', '--manager'], {});
      expect(none.out).toContain('No manager found');
      expect(process.exitCode).toBeUndefined();
      const reports = await run('people', ['org', '--reports', '--json'], { '/me/directReports': { json: { value: [{ displayName: 'Zed', userPrincipalName: 'zed@a.example' }] } } });
      expect(JSON.parse(reports.out)).toMatchObject({ reports: [{ name: 'Zed', emails: ['zed@a.example'] }] });
    });

    it('org with no flag summarises manager, report count and colleagues', async () => {
      const sink = await run('people', ['org'], {
        '/me/manager': { json: { displayName: 'Mia', mail: 'mia@a.example' } },
        '/me/directReports': { json: { value: [{ displayName: 'Zed' }] } },
        '/me/people': { json: { value: [{ displayName: 'Ann A' }] } },
      });
      expect(sink.out).toContain('Manager: Mia');
      expect(sink.out).toContain('Direct Reports: 1');
      expect(sink.out).toContain('Ann A');
    });
  });
});
