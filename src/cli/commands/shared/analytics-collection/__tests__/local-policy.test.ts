/**
 * The local folder's hook policy: the lead's `--include-external` read from the sync settings, the exclusion mark, no
 * stamp, no sign-in, no project.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { LocalPolicy } from '../local-policy.js';
import { markSessionExcluded } from '@/agents/core/analytics-exclusion-mark.js';
import { logger } from '@/utils/logger.js';

let home: string;
/** The adapter's own gate: the local policy never runs it. */
const gate = async (): Promise<'continue'> => {
  throw new Error('the adapter gate ran');
};

async function settings(includeExternal: string | null, bytes?: string): Promise<void> {
  await writeFile(
    join(home, 'analytics-sync.json'),
    bytes ?? JSON.stringify({ webhookUrl: 'https://hooks.example.invalid/x', format: 'json', at: '03:00', includeExternal })
  );
}

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'local-policy-'));
  vi.stubEnv('CODEMIE_HOME', home);
});

afterEach(async () => {
  await logger.close();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('LocalPolicy.admit', () => {
  it('always → continue; never → stop', async () => {
    await settings('always');
    await expect(new LocalPolicy().admit('sid-1', gate)).resolves.toBe('continue');
    await settings('never');
    await expect(new LocalPolicy().admit('sid-1', gate)).resolves.toBe('stop');
  });

  it(`windows → ${process.platform === 'win32' ? 'continue' : 'stop'} on this platform`, async () => {
    await settings('windows');
    await expect(new LocalPolicy().admit('sid-1', gate)).resolves.toBe(process.platform === 'win32' ? 'continue' : 'stop');
  });

  it.each([
    ['no settings file', undefined],
    ['a settings file that does not parse', '{not json'],
  ])('%s → stop for every session', async (_case, bytes) => {
    if (bytes !== undefined) await settings(null, bytes);
    await expect(new LocalPolicy().admit('sid-1', gate)).resolves.toBe('stop');
  });

  it('an excluded session stops under always, another continues', async () => {
    await settings('always');
    await markSessionExcluded('sid-1');
    await expect(new LocalPolicy().admit('sid-1', gate)).resolves.toBe('stop');
    await expect(new LocalPolicy().admit('sid-2', gate)).resolves.toBe('continue');
  });
});

describe('LocalPolicy.onUntracked', () => {
  it('with byFilter writes the mark and runs the adapter step', async () => {
    let ran = false;
    await new LocalPolicy().onUntracked('sid-1', true, async () => {
      ran = true;
    });
    expect(existsSync(join(home, 'analytics', 'excluded', 'sid-1'))).toBe(true);
    expect(ran).toBe(true);
  });

  it('without byFilter writes no mark and runs the adapter step', async () => {
    let ran = false;
    await new LocalPolicy().onUntracked('sid-1', false, async () => {
      ran = true;
    });
    expect(existsSync(join(home, 'analytics', 'excluded'))).toBe(false);
    expect(ran).toBe(true);
  });

  it("a mark that cannot be written still runs the adapter step, and rejects with the mark's error", async () => {
    // A file where the analytics directory goes: the mark's directory cannot be made.
    await writeFile(join(home, 'analytics'), '');
    let ran = false;
    await expect(
      new LocalPolicy().onUntracked('sid-1', true, async () => {
        ran = true;
      })
    ).rejects.toMatchObject({ syscall: 'mkdir' });
    expect(ran).toBe(true);
  });
});

describe('LocalPolicy, the other members', () => {
  it('evidenceInputs answers undefined and never builds', async () => {
    const build = async () => {
      throw new Error('built');
    };
    await expect(new LocalPolicy().evidenceInputs(build)).resolves.toBeUndefined();
  });

  it('authorize answers the allowed value and never runs the check', async () => {
    const allowed = { ok: true };
    const check = async () => {
      throw new Error('checked');
    };
    await expect(new LocalPolicy().authorize(check, allowed)).resolves.toBe(allowed);
  });

  it('scopeCorruptReason names the scope file and the lead\'s install line', () => {
    expect(new LocalPolicy().scopeCorruptReason()).toBe(
      `connector scope configuration is corrupt; fix or delete ${join(home, 'copilot-connectors.json')} and run the \`codemie analytics sync install\` line your team lead shared`
    );
  });

  it("onBatchNotTaken answers 'pass'", () => {
    expect(new LocalPolicy().onBatchNotTaken()).toBe('pass');
  });

  it('eventProject is empty', () => {
    expect(new LocalPolicy().eventProject()).toBe('');
  });
});
