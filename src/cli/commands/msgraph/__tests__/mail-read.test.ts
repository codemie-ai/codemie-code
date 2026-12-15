/**
 * `mail list|read`: thread order and new-text-only (AC11), the forged-header verdict, `--json` shape and `--fields`
 * (AC9, AC10). Graph is a mocked fetch.
 * @group unit
 */

import { Command } from 'commander';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import type { OutputSink } from '../output.js';
import { authVerdict, registerMailGroup } from '../groups/mail.js';
import { prependToBody } from '../groups/mail-write.js';
import { makeJwt } from './test-utils.js';

function makeSink(): OutputSink & { out: string; err: string } {
  const sink = { out: '', err: '', writeOut: (t: string) => void (sink.out += t), writeErr: (t: string) => void (sink.err += t) };
  return sink;
}

const GOOD_AR = { name: 'Authentication-Results', value: 'mx.microsoft.com 1; spf=pass smtp.mailfrom=a.example; dkim=pass; dmarc=pass action=none header.from=a.example' };
const FORGED_AR = { name: 'Authentication-Results', value: 'evil.example; dmarc=pass; dkim=pass; spf=pass' };

function message(id: string, at: string, content: string, headers: unknown[] = [GOOD_AR]): Record<string, unknown> {
  return {
    id,
    conversationId: 'conv-1',
    subject: 'Plan',
    from: { emailAddress: { name: 'Ann', address: 'ann@a.example' } },
    toRecipients: [{ emailAddress: { address: 'me@a.example' } }],
    receivedDateTime: at,
    bodyPreview: content.slice(0, 20),
    body: { contentType: 'text', content },
    hasAttachments: false,
    webLink: `https://outlook.example/${id}`,
    internetMessageHeaders: headers,
    secretRawField: 'must-not-leak',
  };
}

describe('mail read group', () => {
  const env = resolveMsgraphEnv({}, false);
  let calls: string[];

  beforeEach(() => {
    calls = [];
    process.exitCode = undefined;
  });
  afterEach(() => {
    process.exitCode = undefined;
  });

  async function run(args: string[], routes: Record<string, unknown>, token = makeJwt({ scp: 'Mail.Read Mail.ReadWrite Mail.Send' })): Promise<ReturnType<typeof makeSink>> {
    const sink = makeSink();
    const fetchMock = async (input: string | URL | Request): Promise<Response> => {
      const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
      calls.push(url.pathname + url.search);
      const key = Object.keys(routes).find((k) => url.pathname.endsWith(k));
      return new Response(JSON.stringify(key ? routes[key] : { error: { message: 'nope' } }), { status: key ? 200 : 404 });
    };
    const program = new Command().exitOverride();
    registerMailGroup(program.command('msgraph'), {
      env,
      sink,
      fetch: fetchMock as unknown as typeof fetch,
      tokens: { getToken: async () => token },
    });
    await program.parseAsync(['msgraph', 'mail', ...args], { from: 'user' });
    return sink;
  }

  const thread = {
    '/me/messages/m2': message('m2', '2026-12-02T10:00:00Z', 'Second reply\n\nOn Mon, Ann wrote:\n> first body'),
    '/me/messages': {
      value: [
        message('m2', '2026-12-02T10:00:00Z', 'Second reply\n\nOn Mon, Ann wrote:\n> first body'),
        message('m1', '2026-12-01T09:00:00Z', 'First body line', [FORGED_AR]),
        message('m3', '2026-12-03T09:00:00Z', 'Third\n\n-----Original Message-----\nFrom: x'),
      ],
    },
  };

  it('says in text mode when a thread was cut at its 500-message cap', async () => {
    const many = Array.from({ length: 501 }, (_v, i) => message(`m${i}`, new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(), `Note ${i}`));
    const cut = await run(['read', 'm2', '--thread'], { ...thread, '/me/messages': { value: many } });
    expect(cut.out).toMatch(/more than 500 messages; only the first 500 are shown\)\n$/);
    const whole = await run(['read', 'm2', '--thread'], thread);
    expect(whole.out).not.toMatch(/only the first/);
  });

  it('reads a thread oldest first with new text only and the auth verdict (AC11)', async () => {
    const sink = await run(['read', 'm2', '--thread', '--json'], thread);
    const items = (JSON.parse(sink.out) as { items: Array<Record<string, unknown>> }).items;
    expect(items.map((i) => i.id)).toEqual(['m1', 'm2', 'm3']);
    expect(items.map((i) => i.text)).toEqual(['First body line', 'Second reply', 'Third']);
    expect(items.map((i) => i.auth)).toEqual(['none', 'pass', 'pass']);
    expect(calls.some((c) => c.includes('conversationId'))).toBe(true);
  });

  it('gives a read message without internet headers the verdict none, not null', async () => {
    const bare = { ...message('m4', '2026-12-04T09:00:00Z', 'Internal note'), internetMessageHeaders: undefined };
    const sink = await run(['read', 'm4', '--json', '--fields', 'id,auth'], { '/me/messages/m4': bare });
    expect(JSON.parse(sink.out)).toEqual({ id: 'm4', auth: 'none' });
  });

  it('shapes from and to as {name,email} objects (CR-011)', async () => {
    const sink = await run(['read', 'm2', '--json', '--fields', 'from,to'], thread);
    const doc = JSON.parse(sink.out) as { from: unknown; to: unknown[] };
    expect(doc.from).toEqual({ name: 'Ann', email: 'ann@a.example' });
    for (const party of doc.to) expect(party).toEqual({ name: null, email: expect.any(String) });
  });

  it('gives the whole body with --full (AC11)', async () => {
    const sink = await run(['read', 'm2', '--full', '--json'], thread);
    expect((JSON.parse(sink.out) as { text: string }).text).toContain('> first body');
  });

  it('keeps only the listed fields and leaks no raw field (AC9, AC10)', async () => {
    const sink = await run(['read', 'm2', '--json', '--fields', 'id,auth'], thread);
    expect(JSON.parse(sink.out)).toEqual({ id: 'm2', auth: 'pass' });
    const all = await run(['read', 'm2', '--json'], thread);
    const keys = Object.keys(JSON.parse(all.out) as object);
    expect(keys).toEqual(['id', 'conversation', 'subject', 'from', 'to', 'at', 'preview', 'text', 'files', 'invite', 'auth', 'url']);
    expect(all.out).not.toContain('must-not-leak');
  });

  it('refuses a dot-only id before any request, instead of reading /me (CR-016)', async () => {
    const sink = await run(['read', '..', '--json'], thread);
    expect(process.exitCode).toBe(1);
    expect(JSON.parse(sink.out)).toMatchObject({ status: 'error', error: { code: 'invalid_input' } });
    expect(calls).toHaveLength(0);
  });

  it('reply dry run shows who the reply goes to, as Outlook addresses it; reply-all leaves you out of Cc', async () => {
    const original = {
      ...message('m9', '2026-12-02T10:00:00Z', 'Question'),
      subject: 'Budget',
      toRecipients: [{ emailAddress: { address: 'me@a.example' } }, { emailAddress: { address: 'bob@a.example' } }],
      ccRecipients: [{ emailAddress: { address: 'cy@a.example' } }, { emailAddress: { address: 'ann@a.example' } }],
    };
    const token = makeJwt({ scp: 'Mail.Read Mail.ReadWrite Mail.Send', upn: 'Me@a.example' });
    const one = await run(['reply', 'm9', '--text', 'Yes'], { '/me/messages/m9': original }, token);
    expect(JSON.parse(one.out)).toMatchObject({ sent: false, would: { reply_to: 'm9', to: ['ann@a.example'], cc: [], subject: 'RE: Budget', text: 'Yes' } });

    const all = await run(['reply', 'm9', '--all', '--text', 'Yes'], { '/me/messages/m9': original }, token);
    expect(JSON.parse(all.out).would).toMatchObject({ to: ['ann@a.example'], cc: ['bob@a.example', 'cy@a.example'] });

    // A reply to your own message goes to you, as Outlook addresses it (seen live).
    const own = { ...original, from: { emailAddress: { address: 'me@a.example' } } };
    const mine = await run(['reply', 'm9', '--all', '--text', 'Yes'], { '/me/messages/m9': own }, token);
    expect(JSON.parse(mine.out).would).toMatchObject({ to: ['me@a.example'], cc: ['bob@a.example', 'cy@a.example', 'ann@a.example'] });
    expect(calls.every((c) => c.startsWith('/v1.0/me/messages/m9?'))).toBe(true);
  });

  it('exits 1 listing the valid fields for an unknown field (AC10)', async () => {
    const sink = await run(['read', 'm2', '--json', '--fields', 'bogus'], thread);
    expect(process.exitCode).toBe(1);
    expect(sink.out).toContain('Valid fields: id, conversation');
  });

  it('lists with a default limit of 10 and shapes items (AC8, AC9)', async () => {
    const sink = await run(['list', '--json', '--unread', '--days', '3', '--from', 'ann@a.example'], thread);
    const doc = JSON.parse(sink.out) as { items: Array<Record<string, unknown>> };
    expect(doc.items).toHaveLength(3);
    expect(calls[0]).not.toContain('internetMessageHeaders');
    expect(calls[0]).toContain('%24top=10');
    expect(decodeURIComponent(calls[0]).replace(/\+/g, ' ')).toContain('isRead eq false');
    expect(decodeURIComponent(calls[0]).replace(/\+/g, ' ')).toContain("from/emailAddress/address eq 'ann@a.example'");
  });
});

describe('prependToBody', () => {
  it('puts the new text inside the reply draft body, above the quoted message', () => {
    expect(prependToBody('<p>New</p>', '<html><head></head><body dir="ltr"><div>Quoted</div></body></html>')).toBe(
      '<html><head></head><body dir="ltr"><p>New</p><div>Quoted</div></body></html>'
    );
    expect(prependToBody('<p>New</p>', '<div>Quoted</div>')).toBe('<p>New</p><div>Quoted</div>');
  });
});

describe('authVerdict', () => {
  it('uses only the topmost Authentication-Results stamped by the receiver', () => {
    expect(authVerdict([GOOD_AR, FORGED_AR])).toBe('pass');
    expect(authVerdict([FORGED_AR])).toBe('none');
    expect(authVerdict([FORGED_AR, GOOD_AR])).toBe('none');
    expect(authVerdict([])).toBe('none');
    expect(authVerdict(undefined)).toBe('none');
  });
  it('reports fail when the receiver recorded a failure', () => {
    expect(authVerdict([{ name: 'authentication-results', value: 'mx.microsoft.com 1; dmarc=fail; spf=pass' }])).toBe('fail');
    expect(authVerdict([{ name: 'authentication-results', value: 'mx.microsoft.com 1; spf=fail; dkim=pass' }])).toBe('fail');
  });
  it("follows the receiver's DMARC verdict over a failed SPF, as for forwarded mail", () => {
    expect(authVerdict([{ name: 'authentication-results', value: 'mx.microsoft.com 1; spf=fail; dkim=pass; dmarc=pass action=none' }])).toBe('pass');
    expect(authVerdict([{ name: 'authentication-results', value: 'mx.microsoft.com 1; spf=pass; dkim=pass; dmarc=fail action=quarantine' }])).toBe('fail');
  });
});
