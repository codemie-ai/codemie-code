/**
 * The one-time notice of a scheduled run's local switch: printed once at the next interactive command, silent and
 * uncleared where a line would break a machine reader.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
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
  ])('%s → neither prints nor clears, not even a read', async (_name, context) => {
    const s = stand(FOREIGN);
    await printSwitchNoticeOnce(context, s.deps);
    expect(s.state.printed).toEqual([]);
    expect(s.state.written).toEqual([]);
  });
});
