/**
 * Group `mail`: `list`, `read [--thread] [--full]`, `send`, `reply` and `draft`. Reads ask Graph for text bodies and
 * shape every message the same way; the writes live in `mail-write.ts`.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { newText } from '../body.js';
import { MsgraphError } from '../errors.js';
import { buildTarget, encodeSegment, odataString } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  declareCommand,
  emitList,
  fmtLocal,
  pageTokenFor,
  parseFields,
  pageTop,
  pickFields,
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
import { authorise, createRuntime, type GroupDeps } from '../runtime.js';
import { composeOptions, writeCommand, type ComposeFlags } from './mail-write.js';
import { daysAgo, parseDays } from '../time.js';

export type MailGroupDeps = GroupDeps;

const THREAD_CAP = 500;
const READ_NEEDS: readonly ScopeNeed[] = [['Mail.Read', 'Mail.ReadWrite']];
const TEXT_BODY: Readonly<Record<string, string>> = { Prefer: 'outlook.body-content-type="text"' };

/**
 * The verdict is `pass`, `fail` or `none` only: the contract's `internal` value (a message that never left the
 * tenant) was not verified against a live mailbox, so it is not produced (AC11 narrowed).
 *
 * The receiver's authserv-id: the first token of an `Authentication-Results` value. Only a header whose id this
 * accepts is believed; a sender can write any other header. UNVERIFIED against a live mailbox (see task-4 report):
 * Exchange Online may stamp the header without an id, which then reads as `none`.
 */
export function isReceiverAuthservId(id: string): boolean {
  return /(^|\.)(protection\.outlook\.com|mx\.microsoft\.com)$/i.test(id);
}

export type AuthVerdict = 'pass' | 'fail' | 'none';

export interface InternetHeader {
  name?: string;
  value?: string;
}

/** `pass`/`fail` only from the topmost `Authentication-Results` header, and only when the receiver stamped it. */
export function authVerdict(headers: readonly InternetHeader[] | undefined): AuthVerdict {
  const top = headers?.find((h) => h.name?.toLowerCase() === 'authentication-results');
  if (!top?.value) return 'none';
  const [head] = top.value.split(';');
  const id = head.trim().split(/\s+/)[0] ?? '';
  if (!id || id.includes('=') || !isReceiverAuthservId(id)) return 'none';
  const result = (method: string): string | undefined => new RegExp(`(?:^|[\\s;])${method}=(\\w+)`, 'i').exec(top.value ?? '')?.[1]?.toLowerCase();
  // The receiver's DMARC verdict decides when it gave one: DMARC passes on an aligned DKIM signature even where
  // SPF fails, as it does for forwarded mail.
  const dmarc = result('dmarc');
  if (dmarc === 'pass' || dmarc === 'fail') return dmarc;
  return ['dkim', 'spf'].some((m) => result(m) === 'fail') ? 'fail' : 'none';
}

interface Address {
  emailAddress?: { name?: string; address?: string };
}

interface RawMail {
  id?: string;
  conversationId?: string;
  subject?: string | null;
  from?: Address;
  toRecipients?: Address[];
  receivedDateTime?: string;
  sentDateTime?: string;
  bodyPreview?: string;
  body?: { contentType?: string; content?: string };
  hasAttachments?: boolean;
  attachments?: Array<{ name?: string; size?: number }>;
  webLink?: string;
  internetMessageHeaders?: InternetHeader[];
  '@odata.type'?: string;
  meetingMessageType?: string;
}

const MAIL_FIELDS = ['id', 'conversation', 'subject', 'from', 'to', 'at', 'preview', 'text', 'files', 'invite', 'auth', 'url'] as const;

interface Party {
  name: string | null;
  email: string | null;
}

function person(a: Address | undefined): Party | null {
  const e = a?.emailAddress;
  if (!e?.address && !e?.name) return null;
  return { name: e.name ?? null, email: e.address ?? null };
}

function partyText(p: unknown): string {
  const party = p as Party | null;
  if (!party) return '';
  return party.name && party.email ? `${party.name} <${party.email}>` : (party.name ?? party.email ?? '');
}

function inviteOf(raw: RawMail): string | null {
  const type = raw['@odata.type'] ?? '';
  if (raw.meetingMessageType && raw.meetingMessageType !== 'none') return raw.meetingMessageType;
  return /eventMessage/i.test(type) ? 'invite' : null;
}

/**
 * `full` and `loaded` are per call: a list has neither bodies nor headers, so `text` and `auth` are null there. A read
 * asks for the headers (`withHeaders`), so a message that has none gets the verdict `none`, not null.
 */
function shapeMail(raw: RawMail, full: boolean, withHeaders = false): Shaped {
  const loaded = raw.body !== undefined;
  return {
    id: raw.id ?? null,
    conversation: raw.conversationId ?? null,
    subject: raw.subject ?? null,
    from: person(raw.from),
    to: (raw.toRecipients ?? []).map(person).filter((p): p is Party => p !== null),
    at: toUtcIso(raw.receivedDateTime ?? raw.sentDateTime) ?? null,
    preview: raw.bodyPreview ?? null,
    text: loaded ? newText(raw.body, full) : null,
    files: raw.attachments ? raw.attachments.map((a) => ({ name: a.name ?? null, size: a.size ?? null })) : raw.hasAttachments ? null : [],
    invite: inviteOf(raw),
    auth: withHeaders || raw.internetMessageHeaders ? authVerdict(raw.internetMessageHeaders) : null,
    url: raw.webLink ?? null,
  };
}

registerShaper('mail', {
  fields: MAIL_FIELDS,
  shape: (raw) => shapeMail(raw as RawMail, false),
  line: (m) => `${String(m.id)}  ${fmtLocal(m.at as string | null)}  ${partyText(m.from)} | ${String(m.subject ?? '(no subject)')}`,
});
declareCommand({ command: 'mail list', shaper: 'mail', defaultLimit: 10, hardCap: 200, scopes: READ_NEEDS });

const LIST_SELECT = 'id,conversationId,subject,from,toRecipients,receivedDateTime,bodyPreview,hasAttachments,webLink';
const READ_SELECT = `${LIST_SELECT},body,internetMessageHeaders`;

function kql(value: string): string {
  return value.replace(/["\\]/g, ' ').trim();
}

interface ListFlagsRaw {
  folder?: string;
  unread?: boolean;
  search?: string;
  from?: string;
  days?: string;
}

function listQuery(flags: ListFlagsRaw, limit: number): Record<string, string> {
  const query: Record<string, string> = { $top: pageTop(limit, 100), $select: LIST_SELECT };
  const days = parseDays(flags.days);
  if (flags.search !== undefined) {
    // $search cannot be combined with $filter or $orderby, so every condition becomes part of the KQL text.
    const parts = [`"${kql(flags.search)}"`];
    if (flags.from) parts.push(`from:${kql(flags.from).replace(/\s+/g, '')}`);
    if (flags.unread) parts.push('isread:false');
    if (days !== undefined) parts.push(`received>=${daysAgo(days).toISOString().slice(0, 10)}`);
    query.$search = parts.join(' ');
    return query;
  }
  const filters: string[] = [];
  // Graph rejects $orderby on a property the $filter does not start with, hence the always-true date first.
  if (days !== undefined) filters.push(`receivedDateTime ge ${daysAgo(days).toISOString()}`);
  else if (flags.unread || flags.from) filters.push('receivedDateTime ge 1900-01-01T00:00:00Z');
  if (flags.unread) filters.push('isRead eq false');
  if (flags.from) filters.push(`from/emailAddress/address eq '${odataString(flags.from)}'`);
  if (filters.length > 0) query.$filter = filters.join(' and ');
  query.$orderby = 'receivedDateTime desc';
  return query;
}

function mailText(item: Shaped): string {
  return [`From   : ${partyText(item.from)}`, `To     : ${(item.to as unknown[]).map(partyText).join(', ')}`, `Date   : ${fmtLocal(item.at as string | null)}`, `Subject: ${String(item.subject ?? '')}`, `Auth   : ${String(item.auth)}`, '', String(item.text ?? '')].join('\n');
}

/** Registers `mail list`. */
function addList(mail: Command, deps: MailGroupDeps, sink: OutputSink): void {
  addListFlags(mail.command('list').description('List messages (default 10, at most 200)'))
    .option('--folder <name>', 'Mail folder (id or well-known name such as inbox)')
    .option('--unread', 'Only unread messages')
    .option('--search <text>', 'Search text')
    .option('--from <email>', 'Only messages from this address')
    .option('--days <n>', 'Only messages received in the last n days')
    .action(async (raw: ListFlagsRaw & { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('mail list', raw);
        const query = listQuery(raw, flags.limit);
        const rt = createRuntime(deps);
        await authorise(rt, READ_NEEDS);
        const first = (): URL => buildTarget(rt.env, raw.folder ? `/me/mailFolders/${encodeSegment(raw.folder)}/messages` : '/me/messages', query);
        const result = await rt.client.page<RawMail>(resolveListTarget(rt.env, 'mail list', flags.page, first), { limit: flags.limit, headers: TEXT_BODY });
        emitList({ command: 'mail list', items: result.items, flags, total: result.total, nextToken: result.nextLink ? pageTokenFor('mail list', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );
}

/** Registers `mail read`. */
function addRead(mail: Command, deps: MailGroupDeps, sink: OutputSink): void {
  addOutputFlags(mail.command('read <id>').description('Read one message, or its whole conversation with --thread'))
    .option('--thread', 'Every message of the conversation, oldest first, new text only')
    .option('--full', 'Keep quoted history in the text')
    .action(async (id: string, raw: { json?: boolean; fields?: string; thread?: boolean; full?: boolean }) =>
      runAction(raw.json === true, async () => {
        const fields = parseFields('mail', raw.fields);
        const rt = createRuntime(deps);
        await authorise(rt, READ_NEEDS);
        const full = raw.full === true;
        const message = await rt.client.getJson<RawMail>(
          buildTarget(rt.env, `/me/messages/${encodeSegment(id)}`, { $select: READ_SELECT, $expand: 'attachments($select=name,size)' }),
          TEXT_BODY
        );
        if (!raw.thread) {
          const shaped = shapeMail(message, full, true);
          if (raw.json) writeJson(sink, pickFields(shaped, fields));
          else sink.writeOut(`${mailText(shaped)}\n`);
          return;
        }
        if (!message.conversationId) throw new MsgraphError('graph_error', 'The message has no conversation to read.');
        // Graph refuses $orderby next to a conversationId filter, so the thread is sorted here, oldest first.
        const query = { $filter: `conversationId eq '${odataString(message.conversationId)}'`, $top: '100', $select: READ_SELECT };
        const result = await rt.client.page<RawMail>(buildTarget(rt.env, '/me/messages', query), { limit: THREAD_CAP, headers: TEXT_BODY });
        const ordered = [...result.items].sort((a, b) => Date.parse(a.receivedDateTime ?? '') - Date.parse(b.receivedDateTime ?? ''));
        const shaped = ordered.map((m) => shapeMail(m, full, true));
        if (raw.json) writeJson(sink, { items: shaped.map((m) => pickFields(m, fields)), ...(result.more ? { truncated: true } : {}) });
        else {
          sink.writeOut(`${shaped.map(mailText).join('\n\n----\n\n')}\n`);
          if (result.more) sink.writeOut(`(the thread has more than ${THREAD_CAP} messages; only the first ${THREAD_CAP} are shown)\n`);
        }
      }, sink)
    );
}

/** Registers `mail send`. */
function addSend(mail: Command, deps: MailGroupDeps, sink: OutputSink): void {
  composeOptions(mail.command('send').description('Send a message (a dry run without --yes)'), true)
    .option('--yes', 'Really send')
    .action((flags: ComposeFlags) => writeCommand(deps, sink, 'send', flags));
}

/** Registers `mail reply`. */
function addReply(mail: Command, deps: MailGroupDeps, sink: OutputSink): void {
  composeOptions(mail.command('reply <id>').description('Reply to a message (a dry run without --yes)'), false)
    .option('--all', 'Reply to everyone')
    .option('--yes', 'Really send')
    .action((id: string, flags: ComposeFlags) => writeCommand(deps, sink, 'reply', flags, id));
}

/** Registers `mail draft`. */
function addDraft(mail: Command, deps: MailGroupDeps, sink: OutputSink): void {
  composeOptions(mail.command('draft').description('Save a message as a draft; nothing is sent'), true)
    .option('--html', 'The --file or --text content is already HTML and is used as it is')
    .action((flags: ComposeFlags) => writeCommand(deps, sink, 'draft', flags));
}

/** Registers `codemie msgraph mail`: list and read messages, send, reply and draft. */
export function registerMailGroup(parent: Command, deps: MailGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const mail = parent.command('mail').description('Read, send and draft Outlook mail');

  addList(mail, deps, sink);
  addRead(mail, deps, sink);
  addSend(mail, deps, sink);
  addReply(mail, deps, sink);
  addDraft(mail, deps, sink);
}
