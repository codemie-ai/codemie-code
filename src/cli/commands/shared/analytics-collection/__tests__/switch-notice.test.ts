/**
 * The one-time notice of a scheduled run's local switch: printed once at the next interactive command, silent and
 * uncleared where a line would break a machine reader.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setUpHome, tearDownHome } from './stand.js';
import { NOTICE_TEXT, printSwitchNoticeOnce, type SwitchNoticeDeps } from '../switch-notice.js';

const FOREIGN = { webhookUrl: 'https://hooks.example.invalid/x', other: { keep: ['me'] }, local: true, localSwitchNotice: true };

interface Stand {
  deps: SwitchNoticeDeps;
  state: { reads: number; printed: string[]; written: string[] };
}

function stand(stored: unknown, overrides: Partial<SwitchNoticeDeps> = {}): Stand {
  const state = { reads: 0, printed: [] as string[], written: [] as string[] };
  const deps: SwitchNoticeDeps = {
    readSettingsRaw: async () => {
      state.reads += 1;
      return stored === null ? null : JSON.stringify(stored);
    },
    writeSettingsRaw: async (raw) => {
      state.written.push(raw);
    },
    print: (text) => state.printed.push(text),
    interactive: () => true,
    ...overrides,
  };
  return { deps, state };
}

describe('printSwitchNoticeOnce', () => {
  it('prints once and clears the field, keeping every other key', async () => {
    const s = stand(FOREIGN);
    await printSwitchNoticeOnce({ command: 'list', json: false }, s.deps);
    expect(s.state.printed).toEqual([NOTICE_TEXT]);
    expect(s.state.written).toHaveLength(1);
    expect(JSON.parse(s.state.written[0])).toEqual({ webhookUrl: FOREIGN.webhookUrl, other: FOREIGN.other, local: true });
  });

  it('no field set: one read, no write, no print', async () => {
    const s = stand({ local: true });
    await printSwitchNoticeOnce({ command: 'list', json: false }, s.deps);
    expect(s.state.reads).toBe(1);
    expect(s.state.written).toEqual([]);
    expect(s.state.printed).toEqual([]);
  });

  it('no settings file: no print, no write', async () => {
    const s = stand(null);
    await printSwitchNoticeOnce({ command: 'list', json: false }, s.deps);
    expect(s.state.written).toEqual([]);
    expect(s.state.printed).toEqual([]);
  });

  it('field set but local not: clears without printing', async () => {
    const s = stand({ webhookUrl: 'x', localSwitchNotice: true });
    await printSwitchNoticeOnce({ command: 'list', json: false }, s.deps);
    expect(s.state.printed).toEqual([]);
    expect(JSON.parse(s.state.written[0])).toEqual({ webhookUrl: 'x' });
  });

  it('a failed clearing write is silent', async () => {
    const s = stand(FOREIGN, { writeSettingsRaw: async () => Promise.reject(new Error('EACCES')) });
    await expect(printSwitchNoticeOnce({ command: 'list', json: false }, s.deps)).resolves.toBeUndefined();
  });

  it('a failed read is silent', async () => {
    const s = stand(FOREIGN, { readSettingsRaw: async () => Promise.reject(new Error('EACCES')) });
    await expect(printSwitchNoticeOnce({ command: 'list', json: false }, s.deps)).resolves.toBeUndefined();
    expect(s.state.printed).toEqual([]);
  });

  it.each([
    ['hook', { command: 'hook', json: false }],
    ['sync run --scheduled', { command: 'analytics sync run --scheduled', json: false }],
    ['--json', { command: 'analytics', json: true }],
    ['completion', { command: 'completion', json: false }],
    ['mcp-proxy', { command: 'mcp-proxy', json: false }],
  ])('%s → neither prints nor clears, not even a read', async (_name, context) => {
    const s = stand(FOREIGN);
    await printSwitchNoticeOnce(context, s.deps);
    expect(s.state.printed).toEqual([]);
    expect(s.state.written).toEqual([]);
    expect(s.state.reads).toBe(0);
  });

  it('a command whose output is piped or redirected → neither prints nor clears: the notice waits for a terminal', async () => {
    const s = stand(FOREIGN, { interactive: () => false });
    await printSwitchNoticeOnce({ command: 'log', json: false }, s.deps);
    expect(s.state.printed).toEqual([]);
    expect(s.state.written).toEqual([]);
    expect(s.state.reads).toBe(0);
  });

  describe('with the real streams', () => {
    let home: string;
    let errors: string[];
    let logs: string[];
    const tty = { out: process.stdout.isTTY, err: process.stderr.isTTY };
    const setTty = (out: boolean, err: boolean): void => {
      Object.defineProperty(process.stdout, 'isTTY', { value: out, configurable: true });
      Object.defineProperty(process.stderr, 'isTTY', { value: err, configurable: true });
    };
    const settingsFile = (): string => join(home, 'analytics-sync.json');

    beforeEach(() => {
      home = setUpHome();
      errors = [];
      logs = [];
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => void errors.push(args.map(String).join(' ')));
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => void logs.push(args.map(String).join(' ')));
      writeFileSync(settingsFile(), JSON.stringify(FOREIGN));
    });
    afterEach(async () => {
      setTty(tty.out as boolean, tty.err as boolean);
      vi.restoreAllMocks();
      await tearDownHome(home);
    });

    it('on a terminal the notice goes to stderr, never to stdout, and the field is cleared', async () => {
      setTty(true, true);
      await printSwitchNoticeOnce({ command: 'list', json: false });
      expect(errors).toEqual([NOTICE_TEXT]);
      expect(logs).toEqual([]);
      expect(JSON.parse(readFileSync(settingsFile(), 'utf-8'))).not.toHaveProperty('localSwitchNotice');
    });

    it.each([
      ['stdout piped (eval "$(codemie completion bash)", an ACP launch)', false, true],
      ['stderr redirected', true, false],
    ])('%s → nothing printed, the field stays', async (_name, out, err) => {
      setTty(out, err);
      await printSwitchNoticeOnce({ command: 'list', json: false });
      expect(errors).toEqual([]);
      expect(logs).toEqual([]);
      expect(JSON.parse(readFileSync(settingsFile(), 'utf-8')).localSwitchNotice).toBe(true);
    });
  });
});
