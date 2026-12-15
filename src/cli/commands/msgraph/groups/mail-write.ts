/**
 * The write half of group `mail`: `send`, `reply` and `draft`. Every input is checked before any request (AC18), and
 * every write goes through the write gate (a dry run without --yes). A send with attachments, and every reply, is made
 * as a draft, filled, then sent: a failure before the send deletes the draft and reports that nothing was sent; the
 * draft is deleted after a definite refusal of the send itself and kept after an unknown outcome.
 */

import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import type { Command } from 'commander';
import { decodeJwtPayload } from '../auth/scopes.js';
import { MsgraphError, invalidInput } from '../errors.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
import { uploadFileInChunks } from '../graph/upload.js';
import { runAction, type OutputSink } from '../output.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { collect, describeAttachments, parseRecipients, resolveBody, runWrite, type ResolvedBody } from '../write.js';

/** Below 3 MiB an attachment travels inside the draft request; Graph takes upload sessions from 3 MB (as the former skill script did). */
const INLINE_ATTACHMENT_MAX = 3 * 1024 * 1024;
const ATTACHMENT_MAX = 150 * 1024 * 1024;

interface Address {
  emailAddress?: { name?: string; address?: string };
}

/** The original message, as far as a reply's addressing needs it. */
interface OriginalMail {
  subject?: string | null;
  from?: Address;
  toRecipients?: Address[];
  ccRecipients?: Address[];
  replyTo?: Address[];
}

const draftPath = (draftId: string): string => `/me/messages/${encodeSegment(draftId)}`;

/** Remove a draft this run made (best effort) and say on stderr whether that worked. */
async function discardDraft(rt: Runtime, draftId: string, sink: OutputSink): Promise<void> {
  try {
    await rt.client.send({ method: 'DELETE', url: buildTarget(rt.env, draftPath(draftId)) });
    sink.writeErr(`Draft ${draftId} was deleted.\n`);
  } catch {
    sink.writeErr(`Draft ${draftId} could not be deleted; remove it from Drafts.\n`);
  }
}

/** A failure before the send call: nothing went out, so no "check Sent Items" hint and no unknown outcome. */
function nothingSent(error: unknown): MsgraphError {
  if (!(error instanceof MsgraphError)) return new MsgraphError('graph_error', `${(error as Error)?.message ?? 'Unexpected error'}. Nothing was sent.`, { cause: error });
  return new MsgraphError(error.code, `${error.message} Nothing was sent.`, {
    hint: error.outcomeUnknown ? undefined : error.hint,
    status: error.status,
    cause: error,
  });
}

/** Send a prepared draft. It is deleted only after a definite refusal (4xx); after an unknown outcome it is kept. */
async function sendDraft(rt: Runtime, draftId: string, sink: OutputSink): Promise<void> {
  try {
    await rt.client.send({ method: 'POST', url: buildTarget(rt.env, `${draftPath(draftId)}/send`) });
  } catch (error) {
    if (error instanceof MsgraphError && error.outcomeUnknown) {
      throw new MsgraphError('graph_error', `${error.message} Draft ${draftId} was kept.`, { hint: error.hint, outcomeUnknown: true, status: error.status });
    }
    await discardDraft(rt, draftId, sink);
    throw error;
  }
}

/** Attach one file to a draft: inline below 3 MB, through an upload session above. */
async function attachFile(rt: Runtime, draftId: string, path: string, size: number): Promise<void> {
  const base = `${draftPath(draftId)}/attachments`;
  const name = basename(path);
  if (size < INLINE_ATTACHMENT_MAX) {
    const data = await readFile(path);
    await rt.client.send({
      method: 'POST',
      url: buildTarget(rt.env, base),
      body: { kind: 'json', value: { '@odata.type': '#microsoft.graph.fileAttachment', name, contentBytes: data.toString('base64') } },
    });
    return;
  }
  const session = await rt.client.send({
    method: 'POST',
    url: buildTarget(rt.env, `${base}/createUploadSession`),
    body: { kind: 'json', value: { AttachmentItem: { attachmentType: 'file', name, size } } },
  });
  const uploadUrl = (session.data as { uploadUrl?: string } | undefined)?.uploadUrl;
  if (!uploadUrl) throw new MsgraphError('graph_error', 'Graph did not return an upload session for the attachment.');
  await uploadFileInChunks({ client: rt.client, uploadUrl, path, size });
}

/** Put the new HTML at the top of a reply draft, inside its `<body>` when it has one, above the quoted message. */
export function prependToBody(html: string, existing: string): string {
  const open = /<body[^>]*>/i.exec(existing);
  if (!open) return html + existing;
  const at = open.index + open[0].length;
  return existing.slice(0, at) + html + existing.slice(at);
}

interface ReplyTarget {
  subject: string;
  to: string[];
  cc: string[];
}

/**
 * Who a reply (or reply-all) goes to, as Outlook addresses it, for the dry run. "To" is the original's Reply-To or
 * sender, you included (a reply to your own message goes to you); reply-all adds the original To and Cc, leaving you
 * and anyone already in "To" out.
 */
async function replyTarget(rt: Runtime, id: string, all: boolean): Promise<ReplyTarget> {
  const original = await rt.client.getJson<OriginalMail>(
    buildTarget(rt.env, `/me/messages/${encodeSegment(id)}`, { $select: 'subject,from,toRecipients,ccRecipients,replyTo' })
  );
  const claims = decodeJwtPayload(await rt.tokens.getToken());
  const self = [claims?.upn, claims?.preferred_username, claims?.email].filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase());
  const addresses = (list: readonly Address[]): string[] => list.map((a) => a.emailAddress?.address).filter((v): v is string => Boolean(v));
  const to = [...new Set(addresses(original.replyTo?.length ? original.replyTo : original.from ? [original.from] : []))];
  const skip = new Set([...self, ...to.map((t) => t.toLowerCase())]);
  const cc = all ? [...new Set(addresses([...(original.toRecipients ?? []), ...(original.ccRecipients ?? [])]).filter((v) => !skip.has(v.toLowerCase())))] : [];
  const subject = original.subject ?? '';
  return { subject: /^re:/i.test(subject) ? subject : `RE: ${subject}`, to, cc };
}

export interface ComposeFlags {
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

/** The options every compose command shares; `withTo` adds recipients and a subject (a reply takes them from the original). */
export function composeOptions(command: Command, withTo: boolean): Command {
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

/** Every input check of a write, before any request (AC18): recipients, the body, the attachments and their sizes. */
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

const recipients = (list: readonly string[]): Array<{ emailAddress: { address: string } }> => list.map((address) => ({ emailAddress: { address } }));

export type WriteKind = 'send' | 'draft' | 'reply';

/** One write command: its checked inputs and the runtime it runs with. */
interface WriteJob {
  kind: WriteKind;
  flags: ComposeFlags;
  replyTo: string | undefined;
  composed: Composed;
  subject: string;
  rt: Runtime;
  sink: OutputSink;
}

interface CreatedDraft {
  id: string;
  url: string | null;
  quoted: string;
}

/** The Graph message of a new mail (send or draft); a reply's content comes from Graph's reply draft instead. */
function newMessage(job: WriteJob): Record<string, unknown> {
  const { composed } = job;
  return {
    subject: job.subject,
    body: { contentType: 'HTML', content: composed.body.html },
    toRecipients: recipients(composed.to),
    ...(composed.cc.length > 0 ? { ccRecipients: recipients(composed.cc) } : {}),
    ...(composed.bcc.length > 0 ? { bccRecipients: recipients(composed.bcc) } : {}),
  };
}

/** Create the draft (a new message, or Graph's reply draft holding the quoted original); its id goes to stderr at once. */
async function createDraft(job: WriteJob): Promise<CreatedDraft> {
  const { rt, replyTo } = job;
  const url =
    replyTo === undefined
      ? buildTarget(rt.env, '/me/messages')
      : buildTarget(rt.env, `/me/messages/${encodeSegment(replyTo)}/${job.flags.all ? 'createReplyAll' : 'createReply'}`);
  const value = replyTo === undefined ? newMessage(job) : {};
  const draft = (await rt.client.send({ method: 'POST', url, body: { kind: 'json', value } })).data as
    | { id?: string; webLink?: string; body?: { content?: string } }
    | undefined;
  if (!draft?.id) throw new MsgraphError('graph_error', 'Graph did not return the draft that was created.');
  job.sink.writeErr(`Draft created: ${draft.id}\n`);
  return { id: draft.id, url: draft.webLink ?? null, quoted: draft.body?.content ?? '' };
}

/** Fill a reply draft with the new text and attach every file. A failure here sent nothing: the draft is removed. */
async function prepareDraft(job: WriteJob, draft: CreatedDraft): Promise<void> {
  const { rt } = job;
  try {
    if (job.replyTo !== undefined) {
      await rt.client.send({
        method: 'PATCH',
        url: buildTarget(rt.env, draftPath(draft.id)),
        body: { kind: 'json', value: { body: { contentType: 'HTML', content: prependToBody(job.composed.body.html, draft.quoted) } } },
      });
    }
    for (const file of job.composed.attachments) await attachFile(rt, draft.id, file.path, file.size);
  } catch (error) {
    await discardDraft(rt, draft.id, job.sink);
    throw nothingSent(error);
  }
}

/** What the dry run shows: the recipients, subject, text and files; for a reply, who Outlook will address it to. */
async function wouldOf(job: WriteJob): Promise<Record<string, unknown>> {
  const { composed, replyTo } = job;
  if (replyTo === undefined) {
    return { to: composed.to, cc: composed.cc, ...(composed.bcc.length > 0 ? { bcc: composed.bcc } : {}), subject: job.subject, text: composed.body.text, attachments: composed.attachments };
  }
  const all = job.flags.all === true;
  const target = await replyTarget(job.rt, replyTo, all);
  return { reply_to: replyTo, all, to: target.to, cc: target.cc, subject: target.subject, text: composed.body.text, attachments: composed.attachments };
}

/** A plain send is one sendMail call; one with attachments, and every reply, goes draft → fill → send. */
async function performSend(job: WriteJob): Promise<Record<string, unknown>> {
  const { rt, composed } = job;
  if (job.kind === 'send' && composed.attachments.length === 0) {
    await rt.client.send({ method: 'POST', url: buildTarget(rt.env, '/me/sendMail'), body: { kind: 'json', value: { message: newMessage(job), saveToSentItems: true } } });
    return { to: composed.to, subject: job.subject };
  }
  const draft = await createDraft(job);
  await prepareDraft(job, draft);
  await sendDraft(rt, draft.id, job.sink);
  // No id: Outlook gives the message a new one when it moves to Sent Items, and the draft's id stops resolving.
  return job.replyTo === undefined ? { to: composed.to, subject: job.subject } : { reply_to: job.replyTo };
}

/** Run `mail send`, `mail reply <id>` or `mail draft`: check every input, then the write gate. */
export async function writeCommand(deps: GroupDeps, sink: OutputSink, kind: WriteKind, flags: ComposeFlags, replyTo?: string): Promise<void> {
  await runAction(flags.json === true, async () => {
    const composed = await compose(flags, kind !== 'reply');
    const rt = createRuntime(deps);
    const job: WriteJob = { kind, flags, replyTo, composed, subject: flags.subject ?? '(no subject)', rt, sink };
    const base = { env: rt.env, yes: flags.yes === true, would: () => wouldOf(job), sink };
    if (kind === 'draft') {
      await runWrite({
        ...base,
        kind: 'draft',
        validate: async () => void (await authorise(rt, ['Mail.ReadWrite'])),
        perform: async () => {
          const draft = await createDraft(job);
          await prepareDraft(job, draft);
          return { sent: false, draft: { id: draft.id, url: draft.url } };
        },
      });
      return;
    }
    const needs = kind === 'reply' || composed.attachments.length > 0 ? ['Mail.ReadWrite', 'Mail.Send'] : ['Mail.Send'];
    await runWrite({ ...base, validate: async () => void (await authorise(rt, needs)), perform: () => performSend(job) });
  }, sink);
}
