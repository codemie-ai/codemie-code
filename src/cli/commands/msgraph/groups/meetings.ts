/**
 * Group `meetings`: `list` online meetings in a window, `transcript` of one meeting as a text body, and Copilot
 * `insights`. A meeting is named by its join URL, by the calendar event id, or by the online-meeting id. Graph only
 * serves transcripts and insights of meetings the signed-in user organised, so a meeting that cannot be found says
 * who organised it (and when that is someone outside your organisation).
 */

import { stat } from 'node:fs/promises';
import type { Command } from 'commander';
import { decodeJwtPayload, ensureScopes, type ScopeNeed } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError, invalidInput } from '../errors.js';
import { createGraphClient, type GraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import {
  addOutputFlags,
  declareCommand,
  emitList,
  processSink,
  registerShaper,
  resolveListFlags,
  runAction,
  toUtcIso,
  writeJson,
  type OutputSink,
  type Shaped,
} from '../output.js';
import { writeLocalFile } from '../write.js';

/** What a test replaces; production passes none. */
export interface MeetingsGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

const DAY_MS = 86_400_000;
const LIST_NEEDS: readonly ScopeNeed[] = [['Calendars.Read', 'Calendars.ReadWrite']];
const TRANSCRIPT_NEEDS: readonly ScopeNeed[] = ['OnlineMeetings.Read', 'OnlineMeetingTranscript.Read.All'];
const INSIGHT_NEEDS: readonly ScopeNeed[] = ['OnlineMeetings.Read', 'OnlineMeetingAiInsight.Read.All'];
const VIEW_CAP = 500;

interface RawMeeting {
  id?: string;
  subject?: string | null;
  start?: { dateTime?: string; timeZone?: string };
  end?: { dateTime?: string; timeZone?: string };
  isOnlineMeeting?: boolean;
  onlineMeeting?: { joinUrl?: string } | null;
  organizer?: { emailAddress?: { name?: string; address?: string } };
}

const pad2 = (n: number): string => String(n).padStart(2, '0');

/** `2026-11-20 12:00 (UTC+3)`: the local time with its offset, as `msgraph.js` printed calendar times. */
function fmtZoned(iso: string | null): string {
  if (!iso) return 'N/A';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const offset = -date.getTimezoneOffset();
  const abs = Math.abs(offset);
  const minutes = abs % 60;
  const label = offset === 0 ? 'UTC' : `UTC${offset < 0 ? '-' : '+'}${Math.floor(abs / 60)}${minutes ? `:${pad2(minutes)}` : ''}`;
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${pad2(date.getHours())}:${pad2(date.getMinutes())} (${label})`;
}

function person(a: { name?: string; address?: string } | undefined): string | null {
  if (!a?.address) return a?.name ?? null;
  return a.name ? `${a.name} <${a.address}>` : a.address;
}

registerShaper('meeting', {
  fields: ['id', 'subject', 'start', 'end', 'join_url', 'organizer'],
  shape(raw: unknown): Shaped {
    const m = raw as RawMeeting;
    return {
      id: m.id ?? null,
      subject: m.subject ?? null,
      start: toUtcIso(m.start) ?? null,
      end: toUtcIso(m.end) ?? null,
      join_url: m.onlineMeeting?.joinUrl ?? null,
      organizer: person(m.organizer?.emailAddress),
    };
  },
  line: (m) => `${String(m.id)}  ${fmtZoned(m.start as string | null).padEnd(28)}  ${String(m.subject ?? '(no title)')}`,
});
declareCommand({ command: 'meetings list', shaper: 'meeting', defaultLimit: 10, hardCap: 200, scopes: LIST_NEEDS });

/** Graph's HTTP status inside a client error message ("Graph answered 404"), when there is one. */
function statusOf(error: unknown): number | undefined {
  if (!(error instanceof MsgraphError)) return undefined;
  const match = /Graph answered (\d{3})/.exec(error.message);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function oq(value: string): string {
  return value.replace(/'/g, "''");
}

function parseDay(value: string, flag: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(new Date(`${value}T00:00:00Z`).getTime())) throw invalidInput(`${flag} must be a date, YYYY-MM-DD.`);
  return new Date(`${value}T00:00:00Z`);
}

interface Runtime {
  env: MsgraphEnv;
  tokens: TokenSource;
  client: GraphClient;
}

function runtimeOf(deps: MeetingsGroupDeps): Runtime {
  const env = deps.env ?? getMsgraphEnv();
  const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
  return { env, tokens, client: createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {}) };
}

/** The domain of the signed-in account, from the token's `upn` claim; undefined when it cannot be read. */
function ownDomain(token: string): string | undefined {
  const claims = decodeJwtPayload(token);
  const name = typeof claims?.upn === 'string' ? claims.upn : typeof claims?.preferred_username === 'string' ? claims.preferred_username : undefined;
  return name?.split('@')[1]?.toLowerCase();
}

interface Resolved {
  meetingId: string;
}

async function meetingByJoinUrl(rt: Runtime, joinUrl: string): Promise<string | undefined> {
  try {
    const data = await rt.client.getJson<{ value?: Array<{ id?: string }> }>(buildTarget(rt.env, '/me/onlineMeetings', { $filter: `joinWebUrl eq '${oq(joinUrl)}'` }));
    return data.value?.[0]?.id;
  } catch (error) {
    // Graph answers 403 or 404 for a meeting someone else organised.
    if (statusOf(error) === 403 || statusOf(error) === 404) return undefined;
    throw error;
  }
}

function notOrganiser(organizer: string | null, address: string | undefined, domain: string | undefined): MsgraphError {
  const external = address !== undefined && domain !== undefined && address.split('@')[1]?.toLowerCase() !== domain;
  if (organizer && external) {
    return new MsgraphError('graph_error', `The meeting is organised by ${organizer}, who is outside your organisation (external), so Graph does not give you its data.`, {
      hint: 'Ask the organiser to share the transcript or recap.',
    });
  }
  if (organizer) {
    return new MsgraphError('graph_error', `The meeting is organised by ${organizer}, not by you; Graph only gives the organiser its transcript and insights.`, {
      hint: 'Ask the organiser, or have them share the transcript.',
    });
  }
  return new MsgraphError('graph_error', 'No meeting you organised matches this reference. If someone outside your organisation (an external organiser) hosted it, Graph does not give you its data.', {
    hint: 'Ask the organiser to share the transcript or recap.',
  });
}

/** A join URL, an event id, or an online-meeting id, resolved to the online-meeting id. */
async function resolveMeeting(rt: Runtime, ref: string, token: string): Promise<Resolved> {
  if (/^https?:\/\//i.test(ref)) {
    const id = await meetingByJoinUrl(rt, ref);
    if (!id) throw notOrganiser(null, undefined, undefined);
    return { meetingId: id };
  }
  try {
    const meeting = await rt.client.getJson<{ id?: string }>(buildTarget(rt.env, `/me/onlineMeetings/${encodeSegment(ref)}`, { $select: 'id' }));
    if (meeting.id) return { meetingId: meeting.id };
  } catch (error) {
    const status = statusOf(error);
    if (status !== 400 && status !== 404) throw error;
  }
  const event = await rt.client.getJson<RawMeeting>(buildTarget(rt.env, `/me/events/${encodeSegment(ref)}`, { $select: 'subject,isOnlineMeeting,onlineMeeting,organizer' }));
  const joinUrl = event.onlineMeeting?.joinUrl;
  if (!event.isOnlineMeeting || !joinUrl) throw invalidInput('This event is not an online meeting.');
  const id = await meetingByJoinUrl(rt, joinUrl);
  if (!id) {
    const organizer = event.organizer?.emailAddress;
    throw notOrganiser(person(organizer), organizer?.address, ownDomain(token));
  }
  return { meetingId: id };
}

const REF_HELP = '<join-url|event-id|meeting-id>';

/** Reads a meeting's transcript (text or VTT) to stdout, or to `--out`. */
function transcriptCommand(parent: Command, deps: MeetingsGroupDeps, sink: OutputSink): void {
  parent
    .command(`transcript ${REF_HELP}`)
    .description('Print the newest transcript of a meeting as text (--vtt for WebVTT)')
    .option('--vtt', 'WebVTT instead of plain text')
    .option('--out <file>', 'Write the transcript to this file instead of printing it')
    .option('--force', 'With --out, overwrite an existing file')
    .option('--json', 'Report an error as a JSON document on stdout')
    .action(async (ref: string, flags: { vtt?: boolean; out?: string; force?: boolean; json?: boolean }) =>
      runAction(flags.json === true, async () => {
        if (flags.out !== undefined && !flags.force) {
          const exists = await stat(flags.out).then(() => true, () => false);
          if (exists) throw invalidInput(`"${flags.out}" already exists; use --force to overwrite it.`);
        }
        const rt = runtimeOf(deps);
        const token = await rt.tokens.getToken();
        ensureScopes(token, TRANSCRIPT_NEEDS);
        const { meetingId } = await resolveMeeting(rt, ref, token);
        const base = `/me/onlineMeetings/${encodeSegment(meetingId)}/transcripts`;
        let list: { value?: Array<{ id?: string; createdDateTime?: string }> };
        try {
          list = await rt.client.getJson(buildTarget(rt.env, base));
        } catch (error) {
          if (statusOf(error) === 403) {
            throw new MsgraphError('graph_error', 'Graph refused the transcript list. It needs the OnlineMeetingTranscript.Read.All permission and that you organised the meeting.', { cause: error });
          }
          throw error;
        }
        const newest = [...(list.value ?? [])].filter((t) => t.id).sort((a, b) => Date.parse(b.createdDateTime ?? '') - Date.parse(a.createdDateTime ?? ''))[0];
        if (!newest?.id) throw new MsgraphError('graph_error', 'This meeting has no transcript (it may not have been recorded, or it is still being processed).');
        const text = await rt.client.getText(buildTarget(rt.env, `${base}/${encodeSegment(newest.id)}/content`), flags.vtt ? 'text/vtt' : 'text/plain');
        if (flags.out !== undefined) {
          await writeLocalFile(flags.out, text, { force: flags.force });
          sink.writeOut(`Transcript saved to ${flags.out}\n`);
          return;
        }
        sink.writeOut(text.endsWith('\n') ? text : `${text}\n`);
      }, sink)
    );
}

interface RawInsight {
  id?: string;
  createdDateTime?: string;
  meetingNotes?: Array<{ title?: string; text?: string; subpoints?: Array<{ title?: string; text?: string }> }>;
  actionItems?: Array<{ title?: string; ownerDisplayName?: string }>;
  viewpoint?: { mentionEvents?: Array<{ eventDateTime?: string; speaker?: { user?: { displayName?: string } }; transcriptUtterance?: string }> };
}

function shapeInsight(raw: RawInsight): Shaped {
  return {
    id: raw.id ?? null,
    created: toUtcIso(raw.createdDateTime) ?? null,
    notes: (raw.meetingNotes ?? []).map((n) => ({
      title: n.title ?? null,
      text: n.text ?? null,
      subpoints: (n.subpoints ?? []).map((s) => ({ title: s.title ?? null, text: s.text ?? null })),
    })),
    actions: (raw.actionItems ?? []).map((a) => ({ title: a.title ?? null, owner: a.ownerDisplayName ?? null })),
    mentions: (raw.viewpoint?.mentionEvents ?? []).map((m) => ({
      at: toUtcIso(m.eventDateTime) ?? null,
      speaker: m.speaker?.user?.displayName ?? null,
      text: (m.transcriptUtterance ?? '').slice(0, 200),
    })),
  };
}

function insightText(item: Shaped): string {
  const out = [`${'═'.repeat(60)}`, `AI Insight ${String(item.id ?? '')}  (${fmtZoned(item.created as string | null)})`];
  const notes = item.notes as Array<{ title: string | null; text: string | null; subpoints: Array<{ title: string | null; text: string | null }> }>;
  if (notes.length > 0) {
    out.push('', 'Meeting Notes:');
    for (const n of notes) {
      out.push(`  • ${n.title ?? ''}`);
      if (n.text) out.push(`    ${n.text}`);
      for (const s of n.subpoints) {
        out.push(`      – ${s.title ?? ''}`);
        if (s.text) out.push(`        ${s.text}`);
      }
    }
  }
  const actions = item.actions as Array<{ title: string | null; owner: string | null }>;
  if (actions.length > 0) {
    out.push('', 'Action Items:');
    for (const a of actions) out.push(`  ☐ ${a.title ?? ''}${a.owner ? `  (owner: ${a.owner})` : ''}`);
  }
  const mentions = item.mentions as Array<{ at: string | null; speaker: string | null; text: string }>;
  if (mentions.length > 0) {
    out.push('', 'Mentions:');
    for (const m of mentions) out.push(`  @ ${fmtZoned(m.at)} ${m.speaker ?? ''}: ${m.text}`);
  }
  return out.join('\n');
}

/** v1.0 first; the aiInsights navigation is documented under beta, so a 404 retries there. */
async function insightGet<T>(rt: Runtime, path: string): Promise<T> {
  try {
    return await rt.client.getJson<T>(buildTarget(rt.env, path));
  } catch (error) {
    if (statusOf(error) !== 404) throw error;
    return rt.client.getJson<T>(buildTarget(rt.env, path, undefined, 'beta'));
  }
}

function insightsCommand(parent: Command, deps: MeetingsGroupDeps, sink: OutputSink): void {
  parent
    .command(`insights ${REF_HELP}`)
    .description('Copilot recap of a meeting: notes, action items, mentions (needs a Microsoft 365 Copilot licence)')
    .option('--json', 'Print the stable JSON shape')
    .action(async (ref: string, flags: { json?: boolean }) =>
      runAction(flags.json === true, async () => {
        const rt = runtimeOf(deps);
        const token = await rt.tokens.getToken();
        ensureScopes(token, INSIGHT_NEEDS);
        const { meetingId } = await resolveMeeting(rt, ref, token);
        const me = await rt.client.getJson<{ id?: string }>(buildTarget(rt.env, '/me', { $select: 'id' }));
        if (!me.id) throw new MsgraphError('graph_error', 'Graph did not return your user id.');
        const base = `/copilot/users/${encodeSegment(me.id)}/onlineMeetings/${encodeSegment(meetingId)}/aiInsights`;
        let list: { value?: Array<{ id?: string }> };
        try {
          list = await insightGet(rt, base);
        } catch (error) {
          const status = statusOf(error);
          if (status === 403) {
            throw new MsgraphError('graph_error', 'AI insights need a Microsoft 365 Copilot licence (and transcription or recording enabled for the meeting).', { cause: error });
          }
          if (status === 404) throw new MsgraphError('graph_error', 'No AI insights are available for this meeting (none generated yet, or an unsupported meeting type).', { cause: error });
          throw error;
        }
        const entries = list.value ?? [];
        if (entries.length === 0) {
          if (flags.json) writeJson(sink, { items: [] });
          else sink.writeOut('No AI insights yet. Insights generate after the meeting ends and can take up to 4 hours.\n');
          return;
        }
        const full: RawInsight[] = [];
        for (const entry of entries) {
          if (!entry.id) continue;
          try {
            full.push(await insightGet<RawInsight>(rt, `${base}/${encodeSegment(entry.id)}`));
          } catch {
            full.push(entry);
          }
        }
        const shaped = full.map(shapeInsight);
        if (flags.json) writeJson(sink, { items: shaped });
        else sink.writeOut(`${shaped.map(insightText).join('\n\n')}\n`);
      }, sink)
    );
}

export function registerMeetingsGroup(parent: Command, deps: MeetingsGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const meetings = parent.command('meetings').description('Online meetings: list, transcripts and Copilot insights');

  addOutputFlags(meetings.command('list').description('List online meetings in a window (default the last 7 days, 10 meetings)'))
    .option('--from <date>', 'Window start, YYYY-MM-DD (UTC)')
    .option('--to <date>', 'Window end, YYYY-MM-DD (UTC, that day included)')
    .option('--subject <text>', 'Only meetings whose subject contains this text')
    .option('--limit <n>', 'Maximum number of meetings')
    .option('--all', 'Show up to the command hard cap')
    .action(async (raw: { from?: string; to?: string; subject?: string; json?: boolean; fields?: string; limit?: string; all?: boolean }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('meetings list', raw);
        const now = new Date();
        const start = raw.from !== undefined ? parseDay(raw.from, '--from') : new Date(now.getTime() - 7 * DAY_MS);
        const end = raw.to !== undefined ? new Date(parseDay(raw.to, '--to').getTime() + DAY_MS) : now;
        if (end.getTime() <= start.getTime()) throw invalidInput('The end of the window must be after its start.');
        const rt = runtimeOf(deps);
        ensureScopes(await rt.tokens.getToken(), LIST_NEEDS);
        const query = {
          startDateTime: start.toISOString(),
          endDateTime: end.toISOString(),
          $top: '100',
          $select: 'id,subject,start,end,isOnlineMeeting,onlineMeeting,organizer',
          $orderby: 'start/dateTime',
        };
        const result = await rt.client.page<RawMeeting>(buildTarget(rt.env, '/me/calendarView', query), { limit: VIEW_CAP });
        const needle = raw.subject?.trim().toLowerCase();
        const online = result.items.filter((e) => e.isOnlineMeeting && e.onlineMeeting?.joinUrl && (!needle || (e.subject ?? '').toLowerCase().includes(needle)));
        emitList({ command: 'meetings list', items: online, flags, more: result.more }, sink);
      }, sink)
    );

  transcriptCommand(meetings, deps, sink);
  insightsCommand(meetings, deps, sink);
}
