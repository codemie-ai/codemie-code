/**
 * Group `teams`: chats and chat messages, teams and channels, channel posts and replies, members and user lookup.
 * `send` and `post` are writes and go through the write gate. Shapers and raw types live in `teams-shape.ts`;
 * groups do not import each other.
 */

import type { Command } from 'commander';
import { MsgraphError, graphStatus, invalidInput } from '../errors.js';
import { buildTarget, encodeSegment, validateNextLink } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  emitList,
  getShaper,
  pageTokenFor,
  parseFields,
  pageTop,
  pickFields,
  processSink,
  resolveListFlags,
  resolveListTarget,
  runAction,
  writeJson,
  type ListFlags,
  type OutputSink,
} from '../output.js';
import { grantedScopes } from '../auth/scopes.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { DAY_MS, parseDays } from '../time.js';
import { collect, parseRecipients, resolveBody, runWrite, type ResolvedBody } from '../write.js';
import {
  CHANNEL_READ,
  CHANNEL_WRITE,
  CHAT_CAP,
  CHAT_READ,
  CHAT_WRITE,
  GROUP_READ,
  isLive,
  type RawChat,
  type RawMember,
  type RawMessage,
  type RawTeam,
  type RawUser,
} from './teams-shape.js';

export type TeamsGroupDeps = GroupDeps;

const CHAT_PAGE = 50;
const SELF_CHAT = '48:notes';
const CHAT_SELECT = 'id,topic,chatType,lastUpdatedDateTime,webUrl';
const CHAT_EXPAND = 'members,lastMessagePreview';
/**
 * Keep the messages created within the last `days` days. `cut` (an older message was dropped) ends the result only
 * where the list is ordered by creation time, newest first.
 */
function withinDays<T extends { createdDateTime?: string }>(items: T[], days: number | undefined): { items: T[]; cut: boolean } {
  if (days === undefined) return { items, cut: false };
  const since = Date.now() - days * DAY_MS;
  const kept = items.filter((m) => Date.parse(m.createdDateTime ?? '') >= since);
  return { items: kept, cut: kept.length < items.length };
}

/** Whether the token carries every scope of `needs` (a token that lists none is not judged here). */
function carries(token: string, needs: readonly string[]): boolean {
  const scopes = grantedScopes(token);
  if (!scopes) return true;
  const granted = new Set(scopes.map((scope) => scope.toLowerCase()));
  return needs.every((need) => granted.has(need.toLowerCase()));
}

function pageSize(flags: ListFlags): string {
  return pageTop(flags.limit, CHAT_PAGE);
}

async function lookupUser(rt: Runtime, email: string): Promise<{ id: string; displayName: string }> {
  const user = await rt.client.getJson<RawUser>(buildTarget(rt.env, `/users/${encodeSegment(email)}`, { $select: 'id,displayName' }));
  if (!user.id) throw new MsgraphError('graph_error', `No user was found for ${email}.`);
  return { id: user.id, displayName: user.displayName ?? email };
}

/**
 * Walk `/me/chats` page by page (50 at a time) through at most {@link CHAT_CAP} chats, keeping those `keep` accepts.
 * With `stopAtFirst` it stops at the first match; `exhausted` says the whole list was seen inside the cap.
 */
async function scanChats(rt: Runtime, keep: (chat: RawChat) => boolean, stopAtFirst: boolean): Promise<{ matches: RawChat[]; exhausted: boolean }> {
  const matches: RawChat[] = [];
  let seen = 0;
  let url: URL | undefined = buildTarget(rt.env, '/me/chats', { $top: String(CHAT_PAGE), $select: CHAT_SELECT, $expand: CHAT_EXPAND });
  while (url) {
    const data: { value?: RawChat[]; '@odata.nextLink'?: string } = await rt.client.getJson(url);
    for (const chat of data.value ?? []) {
      if (seen >= CHAT_CAP) return { matches, exhausted: false };
      seen += 1;
      if (keep(chat)) {
        matches.push(chat);
        if (stopAtFirst) return { matches, exhausted: false };
      }
    }
    const link = data['@odata.nextLink'];
    if (!link) return { matches, exhausted: true };
    if (seen >= CHAT_CAP) return { matches, exhausted: false };
    url = validateNextLink(rt.env, link);
  }
  return { matches, exhausted: true };
}

const isDirectWith = (userId: string) => (chat: RawChat): boolean => chat.chatType === 'oneOnOne' && (chat.id ?? '').toLowerCase().includes(userId.toLowerCase());

interface SendFlags {
  chat?: string;
  to?: string;
  self?: boolean;
  text?: string;
  file?: string;
  ai?: string;
  yes?: boolean;
  json?: boolean;
}

interface PostFlags {
  subject?: string;
  text?: string;
  file?: string;
  ai?: string;
  mention?: string[];
  yes?: boolean;
  json?: boolean;
}

function escapeAttr(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** Registers `teams chats`. */
function addChats(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('chats').description('List your chats (default 10, at most 200)'))
    .option('--with <text>', 'Only chats whose topic or member matches this text (an email address finds the one-on-one chat)')
    .action(async (raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string; with?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('teams chats', raw);
        const rt = createRuntime(deps);
        await authorise(rt, CHAT_READ);
        if (raw.with !== undefined) {
          const needle = raw.with.trim();
          if (!needle) throw invalidInput('--with needs some text or an email address.');
          let keep: (chat: RawChat) => boolean;
          if (needle.includes('@')) {
            const [email] = parseRecipients(needle, '--with');
            keep = isDirectWith((await lookupUser(rt, email)).id);
          } else {
            const lower = needle.toLowerCase();
            keep = (chat) => [chat.topic, ...(chat.members ?? []).flatMap((m) => [m.displayName, m.email])].some((v) => typeof v === 'string' && v.toLowerCase().includes(lower));
          }
          const { matches, exhausted } = await scanChats(rt, keep, false);
          emitList({ command: 'teams chats', items: matches, flags, more: !exhausted && matches.length === 0 }, sink);
          return;
        }
        const first = (): URL => buildTarget(rt.env, '/me/chats', { $top: pageSize(flags), $select: CHAT_SELECT, $expand: CHAT_EXPAND, $orderby: 'lastMessagePreview/createdDateTime desc' });
        const result = await rt.client.page<RawChat>(resolveListTarget(rt.env, 'teams chats', flags.page, first), { limit: flags.limit });
        emitList({ command: 'teams chats', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('teams chats', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );
}

/** Registers `teams read`. */
function addRead(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('read <chat>').description('Read the messages of a chat, oldest first (default 30, at most 400)'))
    .option('--days <n>', 'Only messages from the last n days')
    .action(async (chat: string, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string; days?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('teams read', raw);
        const days = parseDays(raw.days);
        const rt = createRuntime(deps);
        await authorise(rt, CHAT_READ);
        // Graph answers 400 when $select is used on chat messages. Its default order is by last change, so an old
        // message edited today would come first: ordered by creation, an older message ends the --days window.
        const first = (): URL => buildTarget(rt.env, `/me/chats/${encodeSegment(chat)}/messages`, { $top: pageSize(flags), $orderby: 'createdDateTime desc' });
        const result = await rt.client.page<RawMessage>(resolveListTarget(rt.env, 'teams read', flags.page, first), { limit: flags.limit });
        const recent = withinDays(result.items.filter(isLive), days);
        const more = recent.cut ? false : result.more;
        emitList({ command: 'teams read', items: [...recent.items].reverse(), flags, nextToken: result.nextLink && !recent.cut ? pageTokenFor('teams read', result.nextLink) : undefined, more }, sink);
      }, sink)
    );
}

/** Registers `teams send`. */
function addSend(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  teams
    .command('send')
    .description('Send a chat message to a chat, a person or yourself (a dry run unless --yes)')
    .option('--chat <id>', 'Chat id')
    .option('--to <email>', 'Send to the existing one-on-one chat with this person')
    .option('--self', 'Send to your own notes chat')
    .option('--text <text>', 'The message')
    .option('--file <path>', 'A Markdown file with the message')
    .option('--ai <model>', 'Append the disclosure line naming the model')
    .option('--yes', 'Send the message; without it only the dry run prints')
    .option('--json', 'Report an error as a JSON document on stdout')
    .action(async (flags: SendFlags) =>
      runAction(flags.json === true, async () => {
        const targets = [flags.chat !== undefined, flags.to !== undefined, flags.self === true].filter(Boolean).length;
        if (targets !== 1) throw invalidInput('Give exactly one of --chat, --to or --self.');
        const body: ResolvedBody = await resolveBody({ file: flags.file, text: flags.text, ai: flags.ai });
        const to = flags.to === undefined ? undefined : parseRecipients(flags.to, '--to')[0];
        if (flags.to !== undefined && to === undefined) throw invalidInput('--to needs an email address.');
        const rt = createRuntime(deps);
        let resolved: Promise<{ chat: string; person?: string }> | undefined;
        const target = (): Promise<{ chat: string; person?: string }> => {
          resolved ??= (async () => {
            if (flags.chat !== undefined) return { chat: flags.chat };
            if (flags.self) return { chat: SELF_CHAT };
            const user = await lookupUser(rt, to as string);
            const { matches } = await scanChats(rt, isDirectWith(user.id), true);
            if (matches.length === 0 || !matches[0].id) {
              throw invalidInput(`no existing chat found in the first ${CHAT_CAP}; use \`--chat <id>\``, 'They may need to message you first, or find the chat id with `teams chats`.');
            }
            return { chat: matches[0].id, person: user.displayName };
          })();
          return resolved;
        };
        await runWrite({
          env: rt.env,
          yes: flags.yes === true,
          sink,
          validate: async () => void (await authorise(rt, CHAT_WRITE)),
          would: async () => {
            const { chat, person } = await target();
            return { chat, ...(person ? { person } : {}), text: body.text };
          },
          perform: async () => {
            const { chat } = await target();
            const created = (
              await rt.client.send({ method: 'POST', url: buildTarget(rt.env, `/me/chats/${encodeSegment(chat)}/messages`), body: { kind: 'json', value: { body: { contentType: 'html', content: body.html } } } })
            ).data as RawMessage | undefined;
            if (!created?.id) throw new MsgraphError('graph_error', 'Graph did not return the message that was sent.');
            return { id: created.id, chat };
          },
        });
      }, sink)
    );
}

/** Registers `teams list`. */
function addList(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('list [team]').description('List your teams, or the channels of a team'))
    .action(async (team: string | undefined, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const command = team === undefined ? 'teams list' : 'teams list channels';
        const flags = resolveListFlags(command, raw);
        const rt = createRuntime(deps);
        // Channels of a team are read with Group.Read.All; your teams with Team.ReadBasic.All, or Group.Read.All
        // through /me/memberOf. A token without the scope exits 2 naming it.
        const token = await authorise(rt, team !== undefined ? GROUP_READ : [['Team.ReadBasic.All', 'Group.Read.All']]);
        if (team !== undefined) {
          const first = (): URL => buildTarget(rt.env, `/teams/${encodeSegment(team)}/channels`, { $select: 'id,displayName,description' });
          const result = await rt.client.page<RawTeam>(resolveListTarget(rt.env, command, flags.page, first), { limit: flags.limit });
          emitList({ command, items: result.items, flags, nextToken: result.nextLink ? pageTokenFor(command, result.nextLink) : undefined, more: result.more }, sink);
          return;
        }
        let items: RawTeam[];
        try {
          items = (await rt.client.page<RawTeam>(buildTarget(rt.env, '/me/joinedTeams', { $select: 'id,displayName,description' }), { limit: 5000 })).items;
        } catch (error) {
          if (graphStatus(error) !== 403 || !carries(token, ['Group.Read.All'])) throw error;
          // /me/joinedTeams needs Team.ReadBasic.All; /me/memberOf (Group.Read.All) lists every group, so keep the teams.
          const all = await rt.client.page<RawTeam>(buildTarget(rt.env, '/me/memberOf', { $select: 'id,displayName,description,resourceProvisioningOptions', $top: '999' }), { limit: 50_000 });
          items = all.items.filter((g) => Array.isArray(g.resourceProvisioningOptions) && g.resourceProvisioningOptions.includes('Team'));
        }
        emitList({ command, items, flags }, sink);
      }, sink)
    );
}

/** Registers `teams channel`. */
function addChannel(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('channel <team> <channel>').description('Read the posts of a channel, oldest first (default 30, at most 400)'))
    .option('--days <n>', 'Only posts from the last n days')
    .option('--replies', 'Include the replies of each post')
    .action(async (team: string, channel: string, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string; days?: string; replies?: boolean }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('teams channel', raw);
        const days = parseDays(raw.days);
        const rt = createRuntime(deps);
        await authorise(rt, CHANNEL_READ);
        const first = (): URL => buildTarget(rt.env, `/teams/${encodeSegment(team)}/channels/${encodeSegment(channel)}/messages`, { $top: pageSize(flags), ...(raw.replies ? { $expand: 'replies' } : {}) });
        const result = await rt.client.page<RawMessage>(resolveListTarget(rt.env, 'teams channel', flags.page, first), { limit: flags.limit });
        // Channel posts cannot be ordered by creation time, so --days filters each page and the next page stays open.
        const recent = withinDays(result.items.filter(isLive), days);
        emitList({ command: 'teams channel', items: [...recent.items].reverse(), flags, nextToken: result.nextLink ? pageTokenFor('teams channel', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );
}

/** Registers `teams replies`. */
function addReplies(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('replies <team> <channel> <message>').description('Read the replies to a channel post, oldest first'))
    .action(async (team: string, channel: string, message: string, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('teams replies', raw);
        const rt = createRuntime(deps);
        await authorise(rt, CHANNEL_READ);
        const first = (): URL =>
          buildTarget(rt.env, `/teams/${encodeSegment(team)}/channels/${encodeSegment(channel)}/messages/${encodeSegment(message)}/replies`, { $top: pageSize(flags) });
        const result = await rt.client.page<RawMessage>(resolveListTarget(rt.env, 'teams replies', flags.page, first), { limit: flags.limit });
        const live = result.items.filter(isLive).reverse();
        emitList({ command: 'teams replies', items: live, flags, nextToken: result.nextLink ? pageTokenFor('teams replies', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );
}

/** Registers `teams post`. */
function addPost(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  teams
    .command('post <team> <channel>')
    .description('Post to a channel, optionally mentioning people (a dry run unless --yes)')
    .option('--subject <text>', 'Subject line of the post')
    .option('--text <text>', 'The message')
    .option('--file <path>', 'A Markdown file with the message')
    .option('--ai <model>', 'Append the disclosure line naming the model')
    .option('--mention <email>', 'Mention a person (repeatable)', collect)
    .option('--yes', 'Post the message; without it only the dry run prints')
    .option('--json', 'Report an error as a JSON document on stdout')
    .action(async (team: string, channel: string, flags: PostFlags) =>
      runAction(flags.json === true, async () => {
        const body = await resolveBody({ file: flags.file, text: flags.text, ai: flags.ai });
        const mentions = parseRecipients(flags.mention, '--mention');
        const rt = createRuntime(deps);
        await runWrite({
          env: rt.env,
          yes: flags.yes === true,
          sink,
          validate: async () => void (await authorise(rt, CHANNEL_WRITE)),
          would: () => ({ team, channel, ...(flags.subject ? { subject: flags.subject } : {}), text: body.text, mentions }),
          perform: async () => {
            const people: Array<{ id: string; displayName: string }> = [];
            for (const email of mentions) people.push(await lookupUser(rt, email));
            const tags = people.map((p, i) => `<at id="${i}">${escapeAttr(p.displayName)}</at>`).join(' ');
            const payload: Record<string, unknown> = {
              ...(flags.subject ? { subject: flags.subject } : {}),
              body: { contentType: 'html', content: tags ? `<p>${tags}</p>${body.html}` : body.html },
              ...(people.length > 0
                ? { mentions: people.map((p, i) => ({ id: i, mentionText: p.displayName, mentioned: { user: { id: p.id, displayName: p.displayName, userIdentityType: 'aadUser' } } })) }
                : {}),
            };
            const created = (
              await rt.client.send({ method: 'POST', url: buildTarget(rt.env, `/teams/${encodeSegment(team)}/channels/${encodeSegment(channel)}/messages`), body: { kind: 'json', value: payload } })
            ).data as RawMessage | undefined;
            if (!created?.id) throw new MsgraphError('graph_error', 'Graph did not return the post that was created.');
            return { id: created.id, team, channel };
          },
        });
      }, sink)
    );
}

/** Registers `teams members`. */
function addMembers(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addListFlags(teams.command('members <team>').description('List the members of a team, or of a chat with --chat'))
    .option('--chat', 'The argument is a chat id, not a team id')
    .action(async (id: string, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string; chat?: boolean }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('teams members', raw);
        const rt = createRuntime(deps);
        await authorise(rt, raw.chat ? CHAT_READ : GROUP_READ);
        // A team's id is its group's id: /groups/{id}/members needs only Group.Read.All, which the sign-in requests,
        // where /teams/{id}/members would need TeamMember.Read.All, which it does not (msgraph.js parity).
        const first = (): URL =>
          raw.chat
            ? buildTarget(rt.env, `/me/chats/${encodeSegment(id)}/members`)
            : buildTarget(rt.env, `/groups/${encodeSegment(id)}/members/microsoft.graph.user`, {
                $select: 'id,displayName,userPrincipalName,mail',
                $top: pageTop(flags.limit, 100),
              });
        const result = await rt.client.page<RawMember>(resolveListTarget(rt.env, 'teams members', flags.page, first), { limit: flags.limit });
        emitList({ command: 'teams members', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('teams members', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );
}

/** Registers `teams user`. */
function addUser(teams: Command, deps: TeamsGroupDeps, sink: OutputSink): void {
  addOutputFlags(teams.command('user <email>').description('Look up a person: id, name, title, department')).action(async (email: string, raw: { json?: boolean; fields?: string }) =>
    runAction(raw.json === true, async () => {
      const fields = parseFields('teams user', raw.fields);
      const rt = createRuntime(deps);
      await authorise(rt, ['User.Read']);
      const user = await rt.client.getJson<RawUser>(buildTarget(rt.env, `/users/${encodeSegment(email)}`, { $select: 'id,displayName,userPrincipalName,mail,jobTitle,department' }));
      const shaped = getShaper('teams user').shape(user);
      if (raw.json) writeJson(sink, pickFields(shaped, fields));
      else {
        sink.writeOut(`Display Name : ${String(shaped.name ?? '')}\nEmail        : ${String(shaped.email ?? '')}\nAAD User ID  : ${String(shaped.id ?? '')}\nJob Title    : ${String(shaped.title ?? 'N/A')}\nDepartment   : ${String(shaped.department ?? 'N/A')}\n`);
      }
    }, sink)
  );
}

/** Registers `codemie msgraph teams`: chats, teams and channels, posts, members and people. */
export function registerTeamsGroup(parent: Command, deps: TeamsGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const teams = parent.command('teams').description('Teams chats, teams, channels, channel posts and members');

  addChats(teams, deps, sink);
  addRead(teams, deps, sink);
  addSend(teams, deps, sink);
  addList(teams, deps, sink);
  addChannel(teams, deps, sink);
  addReplies(teams, deps, sink);
  addPost(teams, deps, sink);
  addMembers(teams, deps, sink);
  addUser(teams, deps, sink);
}
