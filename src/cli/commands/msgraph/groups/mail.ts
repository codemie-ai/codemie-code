/**
 * Group `mail`: `list`, `read [--thread] [--full]`, `send`, `reply` and `draft`. Reads ask Graph for text bodies and
 * shape every message the same way. Sends go through the write gate; one with attachments (and every reply) is made
 * as a draft, attached, then sent, and the draft is deleted only after a definite 4xx from the send call.
 */

import { open, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { ensureScopes, type ScopeNeed } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { newText } from '../body.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError, invalidInput } from '../errors.js';
import { createGraphClient, type GraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  declareCommand,
  emitList,
  fmtLocal,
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
import { describeAttachments, parseRecipients, resolveBody, runWrite, type ResolvedBody } from '../write.js';

/** What a test replaces; production passes none. */
export interface MailGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

/** Below this an attachment travels inside the draft request; at or above it uses an upload session. */
const INLINE_ATTACHMENT_MAX = 3_000_000;
/** Graph needs upload chunks in multiples of 320 KiB; ten of them is the largest such size not above 3.2 MiB. */
const UPLOAD_CHUNK_BYTES = 10 * 320 * 1024;
const ATTACHMENT_MAX = 150 * 1024 * 1024;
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
  if (['dmarc', 'dkim', 'spf'].some((m) => result(m) === 'fail')) return 'fail';
  return result('dmarc') === 'pass' ? 'pass' : 'none';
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

/** `full` and `loaded` are per call: a list has neither bodies nor headers, so `text` and `auth` are null there. */
function shapeMail(raw: RawMail, full: boolean): Shaped {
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
    auth: raw.internetMessageHeaders ? authVerdict(raw.internetMessageHeaders) : null,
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

function oq(value: string): string {
  return value.replace(/'/g, "''");
}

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
  const query: Record<string, string> = { $top: String(Math.min(limit, 100)), $select: LIST_SELECT };
  let days: number | undefined;
  if (flags.days !== undefined) {
    if (!/^\d+$/.test(flags.days) || Number.parseInt(flags.days, 10) < 1) throw invalidInput('--days must be a positive whole number.');
    days = Number.parseInt(flags.days, 10);
  }
  if (flags.search !== undefined) {
    // $search cannot be combined with $filter or $orderby, so every condition becomes part of the KQL text.
    const parts = [`"${kql(flags.search)}"`];
    if (flags.from) parts.push(`from:${kql(flags.from).replace(/\s+/g, '')}`);
    if (flags.unread) parts.push('isread:false');
    if (days !== undefined) parts.push(`received>=${new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10)}`);
    query.$search = parts.join(' ');
    return query;
  }
  const filters: string[] = [];
  if (days !== undefined) filters.push(`receivedDateTime ge ${new Date(Date.now() - days * 86_400_000).toISOString()}`);
  else if (flags.unread || flags.from) filters.push('receivedDateTime ge 1900-01-01T00:00:00Z');
  if (flags.unread) filters.push('isRead eq false');
  if (flags.from) filters.push(`from/emailAddress/address eq '${oq(flags.from)}'`);
  if (filters.length > 0) query.$filter = filters.join(' and ');
  query.$orderby = 'receivedDateTime desc';
  return query;
}

function pickFields(item: Shaped, fields: string[] | undefined): Shaped {
  return fields ? Object.fromEntries(Object.entries(item).filter(([key]) => fields.includes(key))) : item;
}

function mailText(item: Shaped): string {
  return [`From   : ${partyText(item.from)}`, `To     : ${(item.to as unknown[]).map(partyText).join(', ')}`, `Date   : ${fmtLocal(item.at as string | null)}`, `Subject: ${String(item.subject ?? '')}`, `Auth   : ${String(item.auth)}`, '', String(item.text ?? '')].join('\n');
}

interface Runtime {
  env: MsgraphEnv;
  tokens: TokenSource;
  client: GraphClient;
}

function runtimeOf(deps: MailGroupDeps): Runtime {
  const env = deps.env ?? getMsgraphEnv();
  const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
  return { env, tokens, client: createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {}) };
}

async function sendDraft(client: GraphClient, env: MsgraphEnv, draftId: string, sink: OutputSink): Promise<void> {
  try {
    await client.send({ method: 'POST', url: buildTarget(env, `/me/messages/${encodeSegment(draftId)}/send`) });
  } catch (error) {
    if (error instanceof MsgraphError && error.outcomeUnknown) {
      throw new MsgraphError('graph_error', `${error.message} Draft ${draftId} was kept.`, { hint: error.hint, outcomeUnknown: true });
    }
    // A definite refusal: nothing was sent, so the draft this run made is removed (best effort).
    await client.send({ method: 'DELETE', url: buildTarget(env, `/me/messages/${encodeSegment(draftId)}`) }).catch(() => undefined);
    sink.writeErr(`Draft ${draftId} was deleted after the send was refused.\n`);
    throw error;
  }
}

async function attachFile(client: GraphClient, env: MsgraphEnv, draftId: string, path: string, size: number): Promise<void> {
  const base = `/me/messages/${encodeSegment(draftId)}/attachments`;
  const name = basename(path);
  if (size < INLINE_ATTACHMENT_MAX) {
    const data = await readFile(path);
    await client.send({
      method: 'POST',
      url: buildTarget(env, base),
      body: { kind: 'json', value: { '@odata.type': '#microsoft.graph.fileAttachment', name, contentBytes: data.toString('base64') } },
    });
    return;
  }
  const session = await client.send({
    method: 'POST',
    url: buildTarget(env, `${base}/createUploadSession`),
    body: { kind: 'json', value: { AttachmentItem: { attachmentType: 'file', name, size } } },
  });
  const uploadUrl = (session.data as { uploadUrl?: string } | undefined)?.uploadUrl;
  if (!uploadUrl) throw new MsgraphError('graph_error', 'Graph did not return an upload session for the attachment.');
  const handle = await open(path, 'r');
  try {
    for (let offset = 0; offset < size; offset += UPLOAD_CHUNK_BYTES) {
      const length = Math.min(UPLOAD_CHUNK_BYTES, size - offset);
      const chunk = Buffer.alloc(length);
      await handle.read(chunk, 0, length, offset);
      await client.send({
        method: 'PUT',
        uploadUrl,
        body: { kind: 'bytes', data: chunk, headers: { 'Content-Range': `bytes ${offset}-${offset + length - 1}/${size}`, 'Content-Length': String(length) } },
      });
    }
  } finally {
    await handle.close();
  }
}

interface ComposeFlags {
  to?: string[];
  cc?: string[];
  bcc?: string[];
  subject?: string;
  html?: boolean;
  file?: string;
  text?: string;
  ai?: string;
  attach?: string[];
  yes?: boolean;
  all?: boolean;
  json?: boolean;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

function composeOptions(command: Command, withTo: boolean): Command {
  if (withTo) command.option('--to <emails>', 'Recipient addresses, comma separated (repeatable)', collect).option('--cc <emails>', 'Cc addresses (repeatable)', collect).option('--bcc <emails>', 'Bcc addresses (repeatable)', collect).option('--subject <text>', 'Subject');
  return command
    .option('--file <markdown>', 'Message body from a Markdown file')
    .option('--text <text>', 'Message body as plain text')
    .option('--ai <model>', 'Append the line saying this model wrote the message')
    .option('--attach <path>', 'Attach a file (repeatable)', collect)
    .option('--json', 'Report an error as a JSON document on stdout');
}

interface Composed {
  to: string[];
  cc: string[];
  bcc: string[];
  body: ResolvedBody;
  attachments: Awaited<ReturnType<typeof describeAttachments>>;
}

async function compose(flags: ComposeFlags, needTo: boolean): Promise<Composed> {
  const to = parseRecipients(flags.to, '--to');
  const cc = parseRecipients(flags.cc, '--cc');
  const bcc = parseRecipients(flags.bcc, '--bcc');
  if (needTo && to.length === 0) throw invalidInput('At least one --to recipient is required.');
  const body = await resolveBody({ file: flags.file, text: flags.text, ai: flags.ai, html: flags.html });
  const attachments = await describeAttachments(flags.attach ?? []);
  const tooBig = attachments.find((a) => a.size > ATTACHMENT_MAX);
  if (tooBig) throw invalidInput(`"${tooBig.path}" is larger than the 150 MiB attachment limit.`);
  return { to, cc, bcc, body, attachments };
}

const recipients = (list: string[]): Array<{ emailAddress: { address: string } }> => list.map((address) => ({ emailAddress: { address } }));

export function registerMailGroup(parent: Command, deps: MailGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const mail = parent.command('mail').description('Read, send and draft Outlook mail');

  addListFlags(mail.command('list').description('List messages (default 10, at most 200)'))
    .option('--folder <name>', 'Mail folder (id or well-known name such as inbox)')
    .option('--unread', 'Only unread messages')
    .option('--search <text>', 'Search text')
    .option('--from <email>', 'Only messages from this address')
    .option('--days <n>', 'Only messages received in the last n days')
    .action(async (raw: ListFlagsRaw & { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('mail list', raw);
        const { env, tokens, client } = runtimeOf(deps);
        ensureScopes(await tokens.getToken(), READ_NEEDS);
        const first = (): URL => buildTarget(env, raw.folder ? `/me/mailFolders/${encodeSegment(raw.folder)}/messages` : '/me/messages', listQuery(raw, flags.limit));
        const result = await client.page<RawMail>(resolveListTarget(env, 'mail list', flags.page, first), { limit: flags.limit, headers: TEXT_BODY });
        emitList({ command: 'mail list', items: result.items, flags, total: result.total, nextToken: result.nextLink ? pageTokenFor('mail list', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );

  addOutputFlags(mail.command('read <id>').description('Read one message, or its whole conversation with --thread'))
    .option('--thread', 'Every message of the conversation, oldest first, new text only')
    .option('--full', 'Keep quoted history in the text')
    .action(async (id: string, raw: { json?: boolean; fields?: string; thread?: boolean; full?: boolean }) =>
      runAction(raw.json === true, async () => {
        const fields = parseFields('mail', raw.fields);
        const { env, tokens, client } = runtimeOf(deps);
        ensureScopes(await tokens.getToken(), READ_NEEDS);
        const full = raw.full === true;
        const message = await client.getJson<RawMail>(
          buildTarget(env, `/me/messages/${encodeSegment(id)}`, { $select: READ_SELECT, $expand: 'attachments($select=name,size)' }),
          TEXT_BODY
        );
        if (!raw.thread) {
          const shaped = shapeMail(message, full);
          if (raw.json) writeJson(sink, pickFields(shaped, fields));
          else sink.writeOut(`${mailText(shaped)}\n`);
          return;
        }
        if (!message.conversationId) throw new MsgraphError('graph_error', 'The message has no conversation to read.');
        const query = { $filter: `conversationId eq '${oq(message.conversationId)}'`, $top: '100', $select: READ_SELECT };
        const result = await client.page<RawMail>(buildTarget(env, '/me/messages', query), { limit: THREAD_CAP, headers: TEXT_BODY });
        const ordered = [...result.items].sort((a, b) => Date.parse(a.receivedDateTime ?? '') - Date.parse(b.receivedDateTime ?? ''));
        const shaped = ordered.map((m) => shapeMail(m, full));
        if (raw.json) writeJson(sink, { items: shaped.map((m) => pickFields(m, fields)), ...(result.more ? { truncated: true } : {}) });
        else sink.writeOut(`${shaped.map(mailText).join('\n\n----\n\n')}\n`);
      }, sink)
    );

  async function writeCommand(kind: 'send' | 'draft' | 'reply', flags: ComposeFlags, replyTo?: string): Promise<void> {
    await runAction(flags.json === true, async () => {
      const composed = await compose(flags, kind === 'send' || kind === 'draft');
      const { env, tokens, client } = runtimeOf(deps);
      const message = (): Record<string, unknown> => ({
        subject: flags.subject ?? '(no subject)',
        body: { contentType: 'HTML', content: composed.body.html },
        toRecipients: recipients(composed.to),
        ...(composed.cc.length > 0 ? { ccRecipients: recipients(composed.cc) } : {}),
        ...(composed.bcc.length > 0 ? { bccRecipients: recipients(composed.bcc) } : {}),
      });
      const createDraft = async (): Promise<{ id: string; url: string | null }> => {
        let draft: { id?: string; webLink?: string; body?: { content?: string } };
        if (replyTo === undefined) {
          draft = (await client.send({ method: 'POST', url: buildTarget(env, '/me/messages'), body: { kind: 'json', value: message() } })).data as typeof draft;
        } else {
          const action = flags.all ? 'createReplyAll' : 'createReply';
          draft = (await client.send({ method: 'POST', url: buildTarget(env, `/me/messages/${encodeSegment(replyTo)}/${action}`), body: { kind: 'json', value: {} } })).data as typeof draft;
        }
        if (!draft?.id) throw new MsgraphError('graph_error', 'Graph did not return the draft that was created.');
        sink.writeErr(`Draft created: ${draft.id}\n`);
        if (replyTo !== undefined) {
          const quoted = draft.body?.content ?? '';
          await client.send({
            method: 'PATCH',
            url: buildTarget(env, `/me/messages/${encodeSegment(draft.id)}`),
            body: { kind: 'json', value: { body: { contentType: 'HTML', content: composed.body.html + quoted } } },
          });
        }
        return { id: draft.id, url: draft.webLink ?? null };
      };
      const attachAll = async (id: string): Promise<void> => {
        for (const file of composed.attachments) await attachFile(client, env, id, file.path, file.size);
      };
      const would = (): Record<string, unknown> => ({
        ...(replyTo !== undefined ? { reply_to: replyTo, all: flags.all === true } : { to: composed.to, cc: composed.cc, ...(composed.bcc.length > 0 ? { bcc: composed.bcc } : {}), subject: flags.subject ?? '(no subject)' }),
        text: composed.body.text,
        attachments: composed.attachments,
      });
      const base = { env, yes: flags.yes === true, would, sink };
      if (kind === 'draft') {
        await runWrite({
          ...base,
          kind: 'draft',
          validate: async () => ensureScopes(await tokens.getToken(), ['Mail.ReadWrite']),
          perform: async () => {
            const draft = await createDraft();
            await attachAll(draft.id);
            return { sent: false, draft };
          },
        });
        return;
      }
      await runWrite({
        ...base,
        validate: async () => ensureScopes(await tokens.getToken(), kind === 'reply' || composed.attachments.length > 0 ? ['Mail.ReadWrite', 'Mail.Send'] : ['Mail.Send']),
        perform: async () => {
          if (kind === 'send' && composed.attachments.length === 0) {
            await client.send({ method: 'POST', url: buildTarget(env, '/me/sendMail'), body: { kind: 'json', value: { message: message(), saveToSentItems: true } } });
            return { to: composed.to, subject: flags.subject ?? '(no subject)' };
          }
          const draft = await createDraft();
          await attachAll(draft.id);
          await sendDraft(client, env, draft.id, sink);
          return replyTo === undefined ? { to: composed.to, subject: flags.subject ?? '(no subject)' } : { reply_to: replyTo };
        },
      });
    }, sink);
  }

  composeOptions(mail.command('send').description('Send a message (a dry run without --yes)'), true)
    .option('--yes', 'Really send')
    .action((flags: ComposeFlags) => writeCommand('send', flags));

  composeOptions(mail.command('reply <id>').description('Reply to a message (a dry run without --yes)'), false)
    .option('--all', 'Reply to everyone')
    .option('--yes', 'Really send')
    .action((id: string, flags: ComposeFlags) => writeCommand('reply', flags, id));

  composeOptions(mail.command('draft').description('Save a message as a draft; nothing is sent'), true)
    .option('--html', 'The --file or --text content is already HTML and is used as it is')
    .action((flags: ComposeFlags) => writeCommand('draft', flags));

}
