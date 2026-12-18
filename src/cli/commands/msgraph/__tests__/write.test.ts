import { mkdir, mkdtemp, readdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DRY_RUN_NEXT } from '../write.js';
import { resolveMsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import type { OutputSink } from '../output.js';
import type { DownloadBody } from '../graph/send.js';
import { asConflict, shellQuote, checkMetadataName, describeAttachments, downloadTarget, parseRecipients, resolveBody, resolveDownloadOut, runWrite, writeLocalFile } from '../write.js';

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
    const plain = await failure(writeLocalFile(file, 'two'));
    expect(plain.message).not.toContain('--force');
    const error = await failure(writeLocalFile(file, 'two', { forceFlag: true }));
    expect(error.code).toBe('invalid_input');
    expect(error.exitCode).toBe(1);
    expect(error.message).toContain('--force');
    expect(await readFile(file, 'utf8')).toBe('one');
    await writeLocalFile(file, 'two', { force: true });
    expect(await readFile(file, 'utf8')).toBe('two');
  });
});

function body(parts: string[], failAfter?: Error, gate?: Promise<void>, contentLength?: number): DownloadBody {
  async function* chunks(): AsyncGenerator<Uint8Array> {
    for (const part of parts) yield new TextEncoder().encode(part);
    if (gate) await gate;
    if (failAfter) throw failAfter;
  }
  return { chunks: chunks(), contentLength };
}

const HIDDEN = ['.', 'e', 'n', 'v'].join('');

describe('checkMetadataName', () => {
  it.each(['', '.', '..', 'a/b', 'a\\b', 'a:b', 'a\u0007b', HIDDEN, 'CON', 'nul.txt', 'COM1', 'claude.md', 'CLAUDE.local.md', 'agents.md', 'Gemini.MD', 'CLAUDE.md.', 'CLAUDE.md ', 'agents.md. .'])(
    'refuses %j',
    (name) => {
      let caught: unknown;
      try {
        checkMetadataName(name);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(MsgraphError);
      expect((caught as MsgraphError).code).toBe('invalid_input');
      expect((caught as MsgraphError).hint).toContain('rename the item or copy it by hand');
    }
  );

  it('refuses a missing name and passes an ordinary one', () => {
    expect(() => checkMetadataName(undefined)).toThrow(MsgraphError);
    expect(checkMetadataName('report.docx')).toBe('report.docx');
  });
});

describe('download target', () => {
  it('takes the metadata name in an existing folder, keeps a file path, refuses outside and missing folders', async () => {
    const cwd = await realpath(await mkdtemp(join(tmpdir(), 'mg-')));
    await mkdir(join(cwd, 'sub'));
    expect(await resolveDownloadOut('sub', cwd)).toEqual({ folder: join(cwd, 'sub') });
    expect(downloadTarget({ folder: join(cwd, 'sub') }, 'r.docx')).toBe(join(cwd, 'sub', 'r.docx'));
    const file = await resolveDownloadOut('sub/mine.bin', cwd);
    expect(file).toEqual({ folder: join(cwd, 'sub'), file: 'mine.bin' });
    expect(downloadTarget(file, 'a/b')).toBe(join(cwd, 'sub', 'mine.bin'));
    expect((await failure(resolveDownloadOut('../elsewhere', cwd))).code).toBe('invalid_input');
    expect((await failure(resolveDownloadOut('nope/file.bin', cwd))).code).toBe('invalid_input');
  });
});

describe('writeLocalFile streams', () => {
  it('a stream that fails midway leaves nothing at the target', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const error = await failure(writeLocalFile(join(dir, 'o.bin'), body(['ab', 'cd'], new Error('boom'))));
    expect(error.code).toBe('graph_error');
    expect(await readdir(dir)).toEqual([]);
  });

  it('writes a stream and reports its size; a short body is an incomplete download', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    expect(await writeLocalFile(join(dir, 'o.bin'), body(['ab', 'cd'], undefined, undefined, 4))).toBe(4);
    expect(await readFile(join(dir, 'o.bin'), 'utf8')).toBe('abcd');
    const short = await failure(writeLocalFile(join(dir, 'p.bin'), body(['ab'], undefined, undefined, 4)));
    expect(short.code).toBe('graph_error');
    expect(short.message).toBe('The download is incomplete; nothing was saved.');
    expect(await readdir(dir)).toEqual(['o.bin']);
  });

  it('a failing buffer write leaves no partial file', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const error = await failure(writeLocalFile(join(dir, 'missing-folder', 'o.txt'), 'text'));
    expect(error.code).toBe('invalid_input');
    expect(await readdir(dir)).toEqual([]);
  });

  it('SIGINT during a stream leaves no temp file and releases the trap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mg-'));
    const before = process.listenerCount('SIGINT');
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    const pending = failure(writeLocalFile(join(dir, 'o.bin'), body(['ab'], undefined, gate)));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(process.listenerCount('SIGINT')).toBe(before + 1);
    process.emit('SIGINT');
    const error = await pending;
    open();
    expect(error.message).toBe('The transfer was interrupted; nothing was saved.');
    expect(await readdir(dir)).toEqual([]);
    expect(process.listenerCount('SIGINT')).toBe(before);
  });
});

describe('precondition, conflict and checkAt', () => {
  const precondition = (given: string | undefined) => ({ given, command: ['planner', 'task', 'update', 'T 1'] as const });

  it('a dry run prints would.ifMatch and a next that carries the command', async () => {
    const perform = vi.fn(async () => ({}));
    await runWrite({ env, sink, yes: false, precondition: precondition(undefined), would: () => ({ ifMatch: 'W/"a",1' }), perform });
    const doc = JSON.parse(out.join(''));
    expect(doc.would.ifMatch).toBe('W/"a",1');
    expect(doc.next).toBe(`${DRY_RUN_NEXT} Run: codemie msgraph planner task update 'T 1' --yes --if-match 'W/"a",1'`);
    expect(perform).not.toHaveBeenCalled();
  });

  it('quotes a shell value', () => {
    expect(shellQuote('W/"JzEtVGFzayBAQEA=",1')).toBe(`'W/"JzEtVGFzayBAQEA=",1'`);
    expect(shellQuote("it's")).toBe(`'it'\\''s'`);
    expect(shellQuote('abc')).toBe('abc');
  });

  it('a --yes run without --if-match is refused before validate', async () => {
    const validate = vi.fn(async () => undefined);
    const perform = vi.fn(async () => ({}));
    const error = await failure(runWrite({ env, sink, yes: true, validate, precondition: precondition(undefined), would: () => ({}), perform }));
    expect(error.exitCode).toBe(1);
    expect(error.hint).toBe('Run the command without --yes first; it prints the --if-match value.');
    expect(validate).not.toHaveBeenCalled();
    expect(perform).not.toHaveBeenCalled();
  });

  it('a blank --if-match is refused like a missing one', async () => {
    for (const blank of ['', '  ']) {
      const perform = vi.fn(async () => ({}));
      const error = await failure(runWrite({ env, sink, yes: true, precondition: precondition(blank), would: () => ({}), perform }));
      expect(error.exitCode).toBe(1);
      expect(perform).not.toHaveBeenCalled();
    }
  });

  it('headless plus --yes without a value is write_refused', async () => {
    const error = await failure(runWrite({ env: headlessEnv, sink, yes: true, precondition: precondition(undefined), would: () => ({}), perform: async () => ({}) }));
    expect(error.code).toBe('write_refused');
    expect(error.exitCode).toBe(3);
  });

  it('performs with a given value', async () => {
    const perform = vi.fn(async () => ({ ok: true }));
    const result = await runWrite({ env, sink, yes: true, precondition: precondition('e1'), would: () => ({}), perform });
    expect(result.sent).toBe(true);
  });

  it('checkAt replaces the hint of an unknown outcome', async () => {
    const perform = async (): Promise<Record<string, unknown>> => {
      throw new MsgraphError('graph_error', 'unknown', { hint: 'old', outcomeUnknown: true, status: 504 });
    };
    const error = await failure(runWrite({ env, sink, yes: true, checkAt: 'Check the task list.', would: () => ({}), perform }));
    expect(error.hint).toBe('Check the task list.');
    expect(error.outcomeUnknown).toBe(true);
    expect(error.status).toBe(504);
  });

  it('asConflict maps listed statuses to a conflict that exits 1', () => {
    const source = new MsgraphError('graph_error', 'precondition', { status: 412 });
    const mapped = asConflict(source, [409, 412], 'Read it again.') as MsgraphError;
    expect(mapped.code).toBe('conflict');
    expect(mapped.exitCode).toBe(1);
    expect(mapped.hint).toBe('Read it again.');
    expect(asConflict(new MsgraphError('graph_error', 'x', { status: 500 }), [412], 'h')).toBeInstanceOf(MsgraphError);
    expect((asConflict(new MsgraphError('graph_error', 'x', { status: 500 }), [412], 'h') as MsgraphError).code).toBe('graph_error');
  });
});
