/**
 * Raw Graph types, stable JSON shapes and command declarations of the `teams` group, split out of `teams.ts` to keep
 * that file short. Importing this module registers the shapers and declarations.
 */

import { newText } from '../body.js';
import type { ScopeNeed } from '../auth/scopes.js';
import { declareCommand, fmtLocal, registerShaper, toUtcIso, type Shaped } from '../output.js';

export const CHAT_READ: readonly ScopeNeed[] = [['Chat.Read', 'Chat.ReadWrite']];
export const CHAT_WRITE: readonly ScopeNeed[] = ['Chat.ReadWrite'];
export const CHANNEL_READ: readonly ScopeNeed[] = ['ChannelMessage.Read.All'];
export const CHANNEL_WRITE: readonly ScopeNeed[] = ['ChannelMessage.Send'];
/** Team members are read through the team's group (as the former skill script did), which the sign-in scope set covers. */
export const GROUP_READ: readonly ScopeNeed[] = ['Group.Read.All'];
/** The chat cap, also the most `--to` and `--with` look through. */
export const CHAT_CAP = 200;
/** The hard cap of `teams read` and `teams channel`. */
const MESSAGE_CAP = 400;

export interface RawFrom {
  user?: { displayName?: string; id?: string };
  application?: { displayName?: string };
}

export interface RawMessage {
  id?: string;
  messageType?: string;
  createdDateTime?: string;
  deletedDateTime?: string | null;
  subject?: string | null;
  from?: RawFrom | null;
  body?: { contentType?: string; content?: string };
  attachments?: Array<{ name?: string | null }>;
  replies?: RawMessage[];
  webUrl?: string;
}

export interface RawChat {
  id?: string;
  topic?: string | null;
  chatType?: string;
  lastUpdatedDateTime?: string;
  webUrl?: string;
  members?: Array<{ displayName?: string | null; email?: string | null }>;
  lastMessagePreview?: { createdDateTime?: string; from?: RawFrom | null; body?: { contentType?: string; content?: string } } | null;
}

export interface RawTeam {
  id?: string;
  displayName?: string;
  description?: string | null;
  resourceProvisioningOptions?: string[];
}

/** A chat member (`conversationMember`: email, userId, roles) or a team's group member (a user: mail, UPN). */
export interface RawMember {
  id?: string;
  displayName?: string;
  email?: string;
  userId?: string;
  roles?: string[];
  mail?: string | null;
  userPrincipalName?: string;
}

export interface RawUser {
  id?: string;
  displayName?: string;
  userPrincipalName?: string;
  mail?: string | null;
  jobTitle?: string | null;
  department?: string | null;
}

function sender(from: RawFrom | null | undefined): string | null {
  return from?.user?.displayName ?? from?.application?.displayName ?? null;
}

function atOf(value: string | undefined): string | null {
  return toUtcIso(value) ?? value ?? null;
}

function textOf(message: RawMessage): string {
  return message.body?.content ? newText(message.body, true) : '';
}

function shapeMessage(raw: RawMessage): Shaped {
  return {
    id: raw.id ?? null,
    at: atOf(raw.createdDateTime),
    from: sender(raw.from),
    text: textOf(raw),
    files: (raw.attachments ?? []).map((a) => a.name ?? null),
  };
}

function messageLine(item: Shaped): string {
  const body = String(item.text ?? '').replace(/\s+/g, ' ').slice(0, 200);
  return `[${fmtLocal(item.at as string | null)}] ${String(item.from ?? 'System')}: ${body}`;
}

/** Deleted messages and system placeholders are not replies a person wrote. */
export function isLive(message: RawMessage): boolean {
  return message.messageType !== 'unknownFutureValue' && !message.deletedDateTime;
}

registerShaper('chat', {
  fields: ['id', 'kind', 'topic', 'members', 'last', 'url'],
  shape(raw) {
    const chat = raw as RawChat;
    const last = chat.lastMessagePreview;
    return {
      id: chat.id ?? null,
      kind: chat.chatType ?? null,
      topic: chat.topic ?? null,
      members: (chat.members ?? []).map((m) => ({ name: m.displayName ?? null, email: m.email ?? null })),
      last: last ? { at: atOf(last.createdDateTime), from: sender(last.from), text: last.body?.content ? newText(last.body, true).slice(0, 200) : '' } : null,
      url: chat.webUrl ?? null,
    };
  },
  line(item) {
    const last = item.last as { at: string | null; from: string | null } | null;
    const stamp = last?.at ? `  ${fmtLocal(last.at)}` : '';
    return `${String(item.id ?? '').padEnd(50)}  ${String(item.kind ?? '').padEnd(10)}  ${String(item.topic ?? '(direct message)')}${stamp}`;
  },
});

registerShaper('chat message', {
  fields: ['id', 'at', 'from', 'text', 'files'],
  shape: (raw) => shapeMessage(raw as RawMessage),
  line: messageLine,
});

registerShaper('channel post', {
  fields: ['id', 'at', 'from', 'subject', 'text', 'replies'],
  shape(raw) {
    const message = raw as RawMessage;
    return {
      id: message.id ?? null,
      at: atOf(message.createdDateTime),
      from: sender(message.from),
      subject: message.subject ?? null,
      text: textOf(message),
      replies: message.replies
        ? message.replies
            .filter(isLive)
            .sort((a, b) => Date.parse(a.createdDateTime ?? '') - Date.parse(b.createdDateTime ?? ''))
            .map((r) => ({ at: atOf(r.createdDateTime), from: sender(r.from), text: textOf(r) }))
        : null,
    };
  },
  // With --replies each post is followed by its replies, oldest first, indented under it.
  line(item) {
    const replies = Array.isArray(item.replies) ? (item.replies as Shaped[]) : [];
    return [`${messageLine(item)}  [${String(item.id)}]`, ...replies.map((reply) => `    └─ ${messageLine(reply)}`)].join('\n');
  },
});

registerShaper('team', {
  fields: ['id', 'name', 'description'],
  shape(raw) {
    const team = raw as RawTeam;
    return { id: team.id ?? null, name: team.displayName ?? null, description: team.description ?? null };
  },
  line: (item) => `${String(item.id ?? '').slice(0, 36)}  ${String(item.name ?? '')}`,
});

registerShaper('channel', {
  fields: ['id', 'name', 'description'],
  shape(raw) {
    const channel = raw as RawTeam;
    return { id: channel.id ?? null, name: channel.displayName ?? null, description: channel.description ?? null };
  },
  line: (item) => `${String(item.id ?? '').padEnd(50)}  ${String(item.name ?? 'N/A')}`,
});

registerShaper('member', {
  fields: ['id', 'name', 'email', 'roles'],
  shape(raw) {
    const member = raw as RawMember;
    return {
      id: member.userId ?? member.id ?? null,
      name: member.displayName ?? null,
      email: member.email ?? member.mail ?? member.userPrincipalName ?? null,
      roles: member.roles ?? [],
    };
  },
  line: (item) => `${String(item.name ?? '')} <${String(item.email ?? '')}>${Array.isArray(item.roles) && item.roles.length > 0 ? `  (${item.roles.join(', ')})` : ''}`,
});

registerShaper('teams user', {
  fields: ['id', 'name', 'email', 'title', 'department'],
  shape(raw) {
    const user = raw as RawUser;
    return {
      id: user.id ?? null,
      name: user.displayName ?? null,
      email: user.mail ?? user.userPrincipalName ?? null,
      title: user.jobTitle ?? null,
      department: user.department ?? null,
    };
  },
  line: (item) => `${String(item.name ?? '')} <${String(item.email ?? '')}>  ${String(item.id ?? '')}`,
});

declareCommand({ command: 'teams chats', shaper: 'chat', defaultLimit: 10, hardCap: CHAT_CAP, scopes: CHAT_READ });
declareCommand({ command: 'teams read', shaper: 'chat message', defaultLimit: 30, hardCap: MESSAGE_CAP, scopes: CHAT_READ });
declareCommand({ command: 'teams list', shaper: 'team', defaultLimit: 50, hardCap: 500, scopes: [] });
declareCommand({ command: 'teams list channels', shaper: 'channel', defaultLimit: 50, hardCap: 500, scopes: [] });
declareCommand({ command: 'teams channel', shaper: 'channel post', defaultLimit: 30, hardCap: MESSAGE_CAP, scopes: CHANNEL_READ });
declareCommand({ command: 'teams replies', shaper: 'chat message', defaultLimit: 50, hardCap: CHAT_CAP, scopes: CHANNEL_READ });
declareCommand({ command: 'teams members', shaper: 'member', defaultLimit: 50, hardCap: 500, scopes: GROUP_READ });
