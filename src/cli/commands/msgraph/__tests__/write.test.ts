import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import type { OutputSink } from '../output.js';
import { describeAttachments, parseRecipients, resolveBody, runWrite, writeLocalFile } from '../write.js';

let out: string[];
let sink: OutputSink;
beforeEach(() => {
  out = [];
  sink = { writeOut: (s) => void out.push(s), writeErr: () => undefined };
});

const env = resolveMsgraphEnv({}, false);
const headlessEnv = resolveMsgraphEnv({ CODEMIE_MSGRAPH_HEADLESS: '1' }, false);

async function failure(promise: Promise<unknown>): Promise<MsgraphError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(MsgraphError);
    return error as MsgraphError;
  }
  throw new Error('expected rejection');
}

describe('dry run (AC16)', () => {
  it('prints sent:false/would/next and performs nothing', async () => {
    const perform = vi.fn(async () => ({ id: 'x' }));
    const result = await runWrite({ env, sink, yes: false, would: () => ({ to: ['a@b.co'], subject: 's' }), perform });
    expect(result.sent).toBe(false);
    expect(perform).not.toHaveBeenCalled();
    const doc = JSON.parse(out.join(''));
    expect(doc.sent).toBe(false);
    expect(doc.would).toEqual({ to: ['a@b.co'], subject: 's' });
    expect(doc.next).toMatch(/Nothing was sent/);
  });

  it('lists attachment paths and sizes', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const file = join(dir, 'a.txt');
    await writeFile(file, 'hello');
    expect(await describeAttachments([file])).toEqual([{ path: file, size: 5 }]);
    expect((await failure(describeAttachments([join(dir, 'missing')]))).code).toBe('invalid_input');
  });

  it('sends with --yes and prints sent:true', async () => {
    const perform = vi.fn(async () => ({ id: 'm1' }));
    const result = await runWrite({ env, sink, yes: true, would: () => ({}), perform });
    expect(result).toEqual({ sent: true, result: { id: 'm1' } });
    expect(JSON.parse(out.join(''))).toEqual({ sent: true, id: 'm1' });
  });

  it('a dry run needs no write permission: the write checks run only with --yes, before the write', async () => {
    const perform = vi.fn(async () => ({}));
    const would = vi.fn(() => ({ to: ['a@b.example'] }));
    const validate = vi.fn((): void => {
      throw new MsgraphError('scope_not_granted', 'Mail.Send is missing');
    });
    await runWrite({ env, sink, yes: false, validate, would, perform });
    expect(validate).not.toHaveBeenCalled();
    expect(JSON.parse(out.join(''))).toMatchObject({ sent: false, would: { to: ['a@b.example'] } });

    out.length = 0;
    expect((await failure(runWrite({ env, sink, yes: true, validate, would, perform }))).code).toBe('scope_not_granted');
    expect(perform).not.toHaveBeenCalled();
    expect(out).toEqual([]);
  });
});

describe('headless (AC30)', () => {
  it('refuses --yes with exit 3 write_refused and sends nothing, before any sign-in or scope check', async () => {
    const perform = vi.fn(async () => ({}));
    const validate = vi.fn(async () => {
      throw new MsgraphError('not_signed_in', 'no token');
    });
    const error = await failure(runWrite({ env: headlessEnv, sink, yes: true, validate, would: () => ({}), perform }));
    expect(validate).not.toHaveBeenCalled();
    expect(error.code).toBe('write_refused');
    expect(error.exitCode).toBe(3);
    expect(error.hint).toMatch(/draft/);
    expect(perform).not.toHaveBeenCalled();
  });

  it('still prints a dry run when headless', async () => {
    const result = await runWrite({ env: headlessEnv, sink, yes: false, would: () => ({ a: 1 }), perform: async () => ({}) });
    expect(result.sent).toBe(false);
  });

  it('exempts a draft', async () => {
    const perform = vi.fn(async () => ({ id: 'd1' }));
    const result = await runWrite({ env: headlessEnv, sink, yes: false, kind: 'draft', would: () => ({}), perform });
    expect(result.sent).toBe(true);
    expect(perform).toHaveBeenCalledOnce();
  });
});

describe('input validation (AC18)', () => {
  it('splits and validates recipients', () => {
    expect(parseRecipients(['a@b.co, c@d.org', 'e@f.io'], '--to')).toEqual(['a@b.co', 'c@d.org', 'e@f.io']);
    expect(() => parseRecipients('a@b.co,not-an-address', '--to')).toThrow(/not-an-address/);
    expect(() => parseRecipients('a@b.co\r\nBcc: x@y.z', '--to')).toThrow(MsgraphError);
    expect(parseRecipients(undefined, '--cc')).toEqual([]);
  });

  it('refuses an empty file, an empty text, and neither/both', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const empty = join(dir, 'e.md');
    await writeFile(empty, '  \n');
    expect((await failure(resolveBody({ file: empty }))).code).toBe('invalid_input');
    expect((await failure(resolveBody({ text: '   ' }))).code).toBe('invalid_input');
    expect((await failure(resolveBody({}))).code).toBe('invalid_input');
    expect((await failure(resolveBody({ file: empty, text: 'x' }))).message).toMatch(/--file.*--text|--text.*--file/);
    expect((await failure(resolveBody({ file: join(dir, 'nope.md') }))).code).toBe('invalid_input');
  });

  it('converts a markdown file to html', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const file = join(dir, 'b.md');
    await writeFile(file, '# Hi\n\n**x** <script>1</script>');
    const body = await resolveBody({ file });
    expect(body.html).toContain('<h1>Hi</h1>');
    expect(body.html).not.toContain('<script');
  });
});

describe('AI disclosure (AC19)', () => {
  it('appends an italic line to the html and the dry-run text', async () => {
    const body = await resolveBody({ text: 'Short note', ai: 'claude-sonnet' });
    expect(body.html).toMatch(/<p><em>[^<]*claude-sonnet[^<]*<\/em><\/p>$/);
    expect(body.text).toContain('Short note');
    expect(body.text).toMatch(/_.*claude-sonnet.*_$/);
    const plain = await resolveBody({ text: 'Short note' });
    expect(plain.html).not.toContain('<em>');
  });

  it('escapes a hostile model name', async () => {
    const body = await resolveBody({ text: 'x', ai: '<b>m</b>' });
    expect(body.html).not.toContain('<b>');
  });
});

describe('--out (AC33)', () => {
  it('refuses an existing file unless --force', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const file = join(dir, 'o.txt');
    await writeLocalFile(file, 'one');
    const error = await failure(writeLocalFile(file, 'two'));
    expect(error.code).toBe('invalid_input');
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain('--force');
    expect(await readFile(file, 'utf8')).toBe('one');
    await writeLocalFile(file, 'two', { force: true });
    expect(await readFile(file, 'utf8')).toBe('two');
  });
});
