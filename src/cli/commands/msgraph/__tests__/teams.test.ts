/**
 * `teams chats|read|send|list|channel|replies|post|members|user`: the joinedTeams 403 fallback, replies, the bounded
 * DM scan and the write gate of `send` and `post` (AC2, AC16). Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import type { OutputSink } from '../output.js';
import { registerTeamsGroup } from '../groups/teams.js';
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

type Handler = (call: Call) => { status?: number; json?: unknown };

const ME_ID = '11111111-aaaa-bbbb-cccc-000000000001';
const PEER_ID = '22222222-aaaa-bbbb-cccc-000000000002';

describe('teams group', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: Call[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });

  async function run(args: string[], handler: Handler = () => ({ status: 404 }), scp = 'Chat.Read Chat.ReadWrite ChannelMessage.Read.All ChannelMessage.Send Group.Read.All'): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      const body = typeof init?.body === 'string' ? (JSON.parse(init.body) as unknown) : undefined;
      const call: Call = { method: init?.method ?? 'GET', path: decodeURIComponent(url.pathname), search: url.search, body };
      calls.push(call);
      const reply = handler(call);
      return new Response(JSON.stringify(reply.json ?? { error: { message: 'nope' } }), { status: reply.status ?? 200 });
    };
    const program = new Command().exitOverride();
    registerTeamsGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => makeJwt({ scp }) },
    });
    await program.parseAsync(['msgraph', 'teams', ...args], { from: 'user' });
    return sink;
  }

  it('list falls back to /me/memberOf on a 403 and keeps only groups that are teams', async () => {
    const sink = await run(['list', '--json'], (c) => {
      if (c.path.endsWith('/me/joinedTeams')) return { status: 403 };
      if (c.path.endsWith('/me/memberOf')) {
        return {
          json: {
            value: [
              { id: 't1', displayName: 'Platform', description: 'x', resourceProvisioningOptions: ['Team'], secretRaw: 'no' },
              { id: 'g2', displayName: 'Mailing list', resourceProvisioningOptions: [] },
            ],
          },
        };
      }
      return { status: 404 };
    });
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items).toEqual([{ id: 't1', name: 'Platform', description: 'x' }]);
    expect(calls.map((c) => c.path)).toEqual(['/v1.0/me/joinedTeams', '/v1.0/me/memberOf']);
    expect(process.exitCode).toBeUndefined();
  });

  it('list <team> prints the channels of that team', async () => {
    const sink = await run(['list', 'team-1'], (c) => (c.path.endsWith('/teams/team-1/channels') ? { json: { value: [{ id: 'ch1', displayName: 'General' }] } } : { status: 404 }));
    expect(sink.out).toContain('ch1');
    expect(sink.out).toContain('General');
  });

  it('replies drops deleted and system messages and prints the oldest first', async () => {
    const sink = await run(['replies', 'team-1', 'ch-1', 'msg-1', '--json'], (c) =>
      c.path.endsWith('/messages/msg-1/replies')
        ? {
            json: {
              value: [
                { id: 'r3', createdDateTime: '2026-12-14T10:03:00Z', from: { user: { displayName: 'Cy' } }, body: { contentType: 'html', content: '<p>third</p>' } },
                { id: 'r2', deletedDateTime: '2026-12-14T10:02:30Z', createdDateTime: '2026-12-14T10:02:00Z', body: { content: 'gone' } },
                { id: 'r1x', messageType: 'unknownFutureValue', createdDateTime: '2026-12-14T10:01:30Z', body: { content: 'sys' } },
                { id: 'r1', createdDateTime: '2026-12-14T10:01:00Z', from: { user: { displayName: 'Bo' } }, body: { contentType: 'text', content: 'first' }, secretRaw: 'no' },
              ],
            },
          }
        : { status: 404 },
    );
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items.map((i) => i.id)).toEqual(['r1', 'r3']);
    expect(doc.items[0]).toMatchObject({ from: 'Bo', at: '2026-12-14T10:01:00.000Z', text: 'first' });
    expect(doc.items[1]).toMatchObject({ text: 'third' });
    expect(JSON.stringify(doc)).not.toContain('secretRaw');
  });

  it('send --to scans at most 200 chats, then fails and never posts', async () => {
    let chatPages = 0;
    const sink = await run(['send', '--to', 'peer@a.example', '--text', 'hi', '--yes'], (c) => {
      if (c.path.endsWith('/users/peer@a.example')) return { json: { id: PEER_ID, displayName: 'Peer' } };
      if (c.path.endsWith('/me/chats') && c.method === 'GET') {
        chatPages += 1;
        const value = Array.from({ length: 50 }, (_, i) => ({ id: `19:other-${chatPages}-${i}@unq.gbl.spaces`, chatType: 'oneOnOne' }));
        return { json: { value, '@odata.nextLink': `https://graph.microsoft.com/v1.0/me/chats?$skiptoken=p${chatPages}` } };
      }
      return { status: 404 };
    });
    expect(process.exitCode).toBe(1);
    expect(sink.err).toContain('no existing chat found in the first 200; use `--chat <id>`');
    expect(chatPages).toBe(4);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('send --to finds the one-on-one chat that holds the user id and posts to it', async () => {
    const sink = await run(['send', '--to', 'peer@a.example', '--text', 'hello', '--yes'], (c) => {
      if (c.path.endsWith('/users/peer@a.example')) return { json: { id: PEER_ID, displayName: 'Peer' } };
      if (c.path.endsWith('/me/chats') && c.method === 'GET') {
        return { json: { value: [{ id: '19:group@thread.v2', chatType: 'group' }, { id: `19:${ME_ID}_${PEER_ID}@unq.gbl.spaces`, chatType: 'oneOnOne' }] } };
      }
      if (c.method === 'POST') return { status: 201, json: { id: 'm-1' } };
      return { status: 404 };
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe(`/v1.0/me/chats/19:${ME_ID}_${PEER_ID}@unq.gbl.spaces/messages`);
    expect(post?.body).toMatchObject({ body: { contentType: 'html', content: '<p>hello</p>' } });
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true, id: 'm-1' });
  });

  it('send without --yes prints the dry run and changes nothing (AC16)', async () => {
    const sink = await run(['send', '--chat', '19:abc@thread.v2', '--text', 'draft me']);
    const doc = JSON.parse(sink.out) as { sent: boolean; would: Record<string, unknown>; next: string };
    expect(doc.sent).toBe(false);
    expect(doc.would).toMatchObject({ chat: '19:abc@thread.v2', text: 'draft me' });
    expect(calls).toHaveLength(0);
    expect(process.exitCode).toBeUndefined();
  });

  it('send --self targets the notes-to-self chat; the three targets are exclusive', async () => {
    const sink = await run(['send', '--self', '--text', 'note', '--yes'], (c) => (c.method === 'POST' ? { status: 201, json: { id: 'm-2' } } : { status: 404 }));
    expect(calls[0]).toMatchObject({ method: 'POST', path: '/v1.0/me/chats/48:notes/messages' });
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true });

    calls.length = 0;
    const bad = await run(['send', '--self', '--chat', 'x', '--text', 'n', '--yes']);
    expect(process.exitCode).toBe(1);
    expect(bad.err).toMatch(/--chat, --to or --self/);
    expect(calls).toHaveLength(0);
  });

  it('post without --yes is a dry run that lists the mentions; --yes resolves them and posts', async () => {
    const dry = await run(['post', 'team-1', 'ch-1', '--text', 'ping', '--mention', 'peer@a.example']);
    expect(JSON.parse(dry.out)).toMatchObject({ sent: false, would: { team: 'team-1', channel: 'ch-1', mentions: ['peer@a.example'] } });
    expect(calls).toHaveLength(0);

    const sink = await run(['post', 'team-1', 'ch-1', '--text', 'ping', '--mention', 'peer@a.example', '--yes'], (c) => {
      if (c.path.endsWith('/users/peer@a.example')) return { json: { id: PEER_ID, displayName: 'Peer' } };
      if (c.method === 'POST') return { status: 201, json: { id: 'p-1' } };
      return { status: 404 };
    });
    const post = calls.find((c) => c.method === 'POST');
    expect(post?.path).toBe('/v1.0/teams/team-1/channels/ch-1/messages');
    expect(post?.body).toMatchObject({
      body: { contentType: 'html', content: expect.stringContaining('<at id="0">Peer</at>') },
      mentions: [{ id: 0, mentionText: 'Peer', mentioned: { user: { id: PEER_ID, displayName: 'Peer', userIdentityType: 'aadUser' } } }],
    });
    expect(JSON.parse(sink.out)).toMatchObject({ sent: true, id: 'p-1' });
  });

  it('chats uses the contract default of 10 and shapes kind, members and last (CR-008, CR-011)', async () => {
    const sink = await run(['chats', '--json'], (c) =>
      c.path.endsWith('/me/chats')
        ? {
            json: {
              value: [
                {
                  id: 'c1',
                  chatType: 'oneOnOne',
                  topic: null,
                  webUrl: 'https://t/c1',
                  members: [{ displayName: 'Bo', email: 'bo@a.example', extraRaw: 'no' }],
                  lastMessagePreview: { createdDateTime: '2026-12-14T10:00:00Z', from: { user: { displayName: 'Bo' } }, body: { contentType: 'text', content: 'hi there' } },
                },
              ],
            },
          }
        : { status: 404 },
    );
    expect(calls[0].search).toContain('%24top=10');
    expect(decodeURIComponent(calls[0].search)).toContain('$expand=members,lastMessagePreview');
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items[0]).toEqual({ id: 'c1', kind: 'oneOnOne', topic: null, members: [{ name: 'Bo', email: 'bo@a.example' }], last: { at: '2026-12-14T10:00:00.000Z', from: 'Bo', text: 'hi there' }, url: 'https://t/c1' });
  });

  it('chats --with matches a topic or member name as text (CR-010)', async () => {
    const sink = await run(['chats', '--with', 'budget', '--json'], (c) =>
      c.path.endsWith('/me/chats')
        ? { json: { value: [{ id: 'c1', chatType: 'group', topic: 'Q4 Budget' }, { id: 'c2', chatType: 'group', topic: 'Lunch' }] } }
        : { status: 404 },
    );
    expect((JSON.parse(sink.out) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual(['c1']);
  });

  it('read --days drops older messages; channel --replies expands replies, and the default does not (CR-010)', async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const sink = await run(['read', '19:abc@thread.v2', '--days', '2', '--json'], (c) =>
      c.path.endsWith('/messages')
        ? { json: { value: [{ id: 'new', createdDateTime: recent, body: { content: 'n' }, attachments: [{ name: 'a.pdf' }] }, { id: 'old', createdDateTime: old, body: { content: 'o' } }] } }
        : { status: 404 },
    );
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items.map((i) => i.id)).toEqual(['new']);
    expect(doc.items[0].files).toEqual(['a.pdf']);
    expect(calls[0].search).toContain('%24top=30');
    // Ordered by creation, so a message edited today but written earlier cannot end the window early.
    expect(decodeURIComponent(calls[0].search).replaceAll('+', ' ')).toContain('$orderby=createdDateTime desc');

    calls.length = 0;
    await run(['channel', 'team-1', 'ch-1', '--replies'], () => ({ json: { value: [] } }));
    expect(decodeURIComponent(calls[0].search)).toContain('$expand=replies');
    calls.length = 0;
    await run(['channel', 'team-1', 'ch-1'], () => ({ json: { value: [] } }));
    expect(calls[0].search).not.toContain('expand');
  });

  it('post --subject is sent, and members <team> reads the team members (CR-010)', async () => {
    await run(['post', 'team-1', 'ch-1', '--text', 'ping', '--subject', 'Heads up', '--yes'], (c) => (c.method === 'POST' ? { status: 201, json: { id: 'p-1' } } : { status: 404 }));
    expect(calls[0].body).toMatchObject({ subject: 'Heads up' });
    calls.length = 0;
    await run(['members', 'team-1'], () => ({ json: { value: [] } }));
    // Through the team's group, which Group.Read.All covers (as the former skill script did); /teams/{id}/members needs a scope the sign-in lacks.
    expect(calls[0].path).toBe('/v1.0/groups/team-1/members/microsoft.graph.user');
  });

  it('members <team> shapes the group users it gets back, with --json and --fields', async () => {
    const sink = await run(['members', 'team-1', '--json'], () => ({
      json: { value: [{ id: 'u1', displayName: 'Bo', mail: 'bo@a.example', userPrincipalName: 'bo@a.example', extraRaw: 'no' }, { id: 'u2', displayName: 'Cy', mail: null, userPrincipalName: 'cy@a.example' }] },
    }));
    expect(JSON.parse(sink.out)).toEqual({
      items: [
        { id: 'u1', name: 'Bo', email: 'bo@a.example', roles: [] },
        { id: 'u2', name: 'Cy', email: 'cy@a.example', roles: [] },
      ],
    });
  });

  it('read leaves out deleted messages and placeholders', async () => {
    const sink = await run(['read', 'chat-1', '--json'], () => ({
      json: {
        value: [
          { id: 'gone', createdDateTime: '2026-12-02T10:00:00Z', deletedDateTime: '2026-12-02T11:00:00Z', body: { content: '' } },
          { id: 'live', createdDateTime: '2026-12-01T10:00:00Z', from: { user: { displayName: 'Bo' } }, body: { contentType: 'text', content: 'hi' } },
        ],
      },
    }));
    expect((JSON.parse(sink.out) as { items: Array<{ id: string }> }).items.map((i) => i.id)).toEqual(['live']);
  });

  it('channel --days keeps the next page: posts are not ordered by creation, so an old one ends nothing', async () => {
    const recent = new Date(Date.now() - 3_600_000).toISOString();
    const old = new Date(Date.now() - 10 * 86_400_000).toISOString();
    const page = { value: [{ id: 'old', createdDateTime: old, body: { content: 'o' } }, { id: 'new', createdDateTime: recent, body: { content: 'n' } }], '@odata.nextLink': `${env.graphV1}/teams/team-1/channels/ch-1/messages?$skiptoken=p2` };
    const sink = await run(['channel', 'team-1', 'ch-1', '--days', '2', '--limit', '2', '--json'], () => ({ json: page }));
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>>; next?: string };
    expect(doc.items.map((i) => i.id)).toEqual(['new']);
    expect(doc.next).toBeTruthy();
  });

  it('channel --replies prints each reply under its post, oldest first', async () => {
    const post = {
      id: 'p1',
      createdDateTime: '2026-12-10T09:00:00Z',
      from: { user: { displayName: 'Ann' } },
      body: { content: 'Plan?' },
      replies: [
        { id: 'r2', createdDateTime: '2026-12-10T11:00:00Z', from: { user: { displayName: 'Cid' } }, body: { content: 'Second' } },
        { id: 'r1', createdDateTime: '2026-12-10T10:00:00Z', from: { user: { displayName: 'Bob' } }, body: { content: 'First' } },
        { id: 'r0', createdDateTime: '2026-12-10T10:30:00Z', deletedDateTime: '2026-12-10T10:31:00Z', body: { content: '' } },
      ],
    };
    const sink = await run(['channel', 'team-1', 'ch-1', '--replies'], () => ({ json: { value: [post] } }));
    const lines = sink.out.split('\n').filter(Boolean);
    expect(lines[0]).toMatch(/Ann: Plan\?/);
    expect(lines[1]).toMatch(/^ {4}└─ .*Bob: First$/);
    expect(lines[2]).toMatch(/^ {4}└─ .*Cid: Second$/);
    expect(lines).toHaveLength(3);
  });

  it('list names both scopes when the token carries neither, and does not fall back without Group.Read.All', async () => {
    const neither = await run(['list'], () => ({ json: { value: [] } }), 'Chat.Read');
    expect(process.exitCode).toBe(2);
    expect(neither.err).toContain('Team.ReadBasic.All or Group.Read.All');
    expect(calls).toHaveLength(0);

    process.exitCode = undefined;
    await run(['list'], (c) => (c.path.endsWith('/me/joinedTeams') ? { status: 403 } : { json: { value: [] } }), 'Team.ReadBasic.All');
    expect(process.exitCode).toBe(1);
    expect(calls.map((c) => c.path)).toEqual(['/v1.0/me/joinedTeams']);
  });

  it('list <team> names Group.Read.All when the token lacks it, before any request', async () => {
    const sink = await run(['list', 'team-1'], () => ({ json: { value: [] } }), 'Chat.Read');
    expect(process.exitCode).toBe(2);
    expect(sink.err).toContain('Group.Read.All');
    expect(calls).toHaveLength(0);
  });

  it('read names the missing scope before any request', async () => {
    const sink = await run(['read', '19:abc@thread.v2'], () => ({ status: 200, json: { value: [] } }), 'User.Read');
    expect(process.exitCode).toBe(2);
    expect(sink.err).toContain('Chat.Read');
    expect(calls).toHaveLength(0);
  });
});
