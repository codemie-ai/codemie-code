/**
 * The consent step of `proxy connect`: `readConnectConsent` (the stored answer and the all-folders carry-over) and
 * `recordConnectConsent` (the answer written into the per-project record). Real stores over a temp home.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import stripAnsi from 'strip-ansi';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

let tempDir: string;

vi.mock('@/utils/paths.js', async () => {
  const actual = await vi.importActual<typeof import('@/utils/paths.js')>('@/utils/paths.js');
  return { ...actual, getCodemiePath: (...p: string[]) => join(tempDir, ...p), resolveHomeDir: (r = '') => join(tempDir, 'home', r) };
});

const destination = { project: 'Secret-Project-Name', environmentUrl: 'https://api.example.com', owner: 'u@example.com' };

describe('connect consent step', () => {
  let out: ReturnType<typeof vi.spyOn>;

  beforeEach(async () => {
    tempDir = await realpath(await mkdtemp(join(tmpdir(), 'codemie-connect-consent-')));
    out = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(async () => {
    await (await import('@/utils/logger.js')).logger.close();
    vi.restoreAllMocks();
    vi.resetModules();
    await rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const printed = (): string[] => out.mock.calls.map(([line]) => stripAnsi(String(line)));
  const key = async () => (await import('@/agents/core/evidence/project-consent.js')).answerKeyOf(destination);
  const answers = async (): Promise<Array<Record<string, unknown>>> => {
    const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
    return readFile(projectConsentPath(), 'utf-8').then((s) => (JSON.parse(s) as { answers: Array<Record<string, unknown>> }).answers, () => []);
  };
  const workConsentFile = (): string => join(tempDir, 'work-consent.json');

  describe('recordConnectConsent', () => {
    it('a yes is written for the destination\'s key and the line names neither project nor folder', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'yes');

      expect(result.ok).toBe(true);
      expect(await answers()).toEqual([expect.objectContaining({ ...(await key()), answer: 'yes' })]);
      expect(printed()).toEqual([
        '✓ Analytics from personal Claude subscriptions will be sent for this project, in every folder (applies to new sessions only).',
        '  Sessions already held for lack of consent: codemie proxy analytics resend',
      ]);
      expect(printed().join('\n')).not.toContain('Secret-Project-Name');
    });

    it('a no is written and the line says these sessions are not reported, with the one grant command', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'no');

      expect(result.ok).toBe(true);
      expect(await answers()).toEqual([expect.objectContaining({ answer: 'no' })]);
      expect(printed()).toEqual([
        '  Analytics from personal Claude subscriptions are not reported for this project — run: codemie proxy analytics consent grant',
      ]);
    });

    it('a write that fails (unreadable record) is a failed result naming the command, the file untouched', async () => {
      const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
      await writeFile(projectConsentPath(), '{ broken');
      const { recordConnectConsent } = await import('../connect-consent.js');

      const result = await recordConnectConsent(await key(), 'yes');

      expect(result.ok).toBe(false);
      expect(printed()[0]).toMatch(/^ {2}Could not record the answer about analytics from personal Claude subscriptions: .*unreadable/);
      expect(printed()[1]).toBe('  the answer was not recorded — run: codemie proxy analytics consent grant');
      expect(await readFile(projectConsentPath(), 'utf-8')).toBe('{ broken');
    });

    it('a connect never writes work-consent.json', async () => {
      const { recordConnectConsent } = await import('../connect-consent.js');
      await recordConnectConsent(await key(), 'yes');
      await expect(readFile(workConsentFile(), 'utf-8')).rejects.toThrow();
    });
  });

  describe('readConnectConsent', () => {
    it('none stored and no old entry: none, no carry-over', async () => {
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(await key())).toEqual({ kind: 'none', carryOver: false });
    });

    it.each(['yes', 'no'] as const)('a stored %s is returned as it is', async (answer) => {
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer(await key(), answer);
      const { readConnectConsent } = await import('../connect-consent.js');
      expect((await readConnectConsent(await key())).kind).toBe(answer);
    });

    it('an old all-folders entry of the same owner and environment is a carry-over; a folder entry is not', async () => {
      const k = await key();
      const { connectAllFolders, connectFolder } = await import('@/agents/core/evidence/consent-store.js');
      const { mkdir } = await import('node:fs/promises');
      const folder = join(tempDir, 'repo');
      await mkdir(folder, { recursive: true });
      await connectFolder({ owner_hash: k.owner_hash, api_identity: k.api_identity, project: k.project }, folder);
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: false });

      await connectAllFolders({ owner_hash: 'b'.repeat(64), api_identity: k.api_identity });
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: false });

      await connectAllFolders({ owner_hash: k.owner_hash, api_identity: k.api_identity });
      expect(await readConnectConsent(k)).toEqual({ kind: 'none', carryOver: true });
    });

    it('an answer wins over the old all-folders entry', async () => {
      const k = await key();
      const { connectAllFolders } = await import('@/agents/core/evidence/consent-store.js');
      await connectAllFolders({ owner_hash: k.owner_hash, api_identity: k.api_identity });
      const { writeAnswer } = await import('@/agents/core/evidence/project-consent.js');
      await writeAnswer(k, 'no');
      const { readConnectConsent } = await import('../connect-consent.js');
      expect((await readConnectConsent(k)).kind).toBe('no');
    });

    it('an unreadable answers record is unreadable', async () => {
      const { projectConsentPath } = await import('@/agents/core/evidence/project-consent.js');
      await writeFile(projectConsentPath(), '{ broken');
      const { readConnectConsent } = await import('../connect-consent.js');
      expect(await readConnectConsent(await key())).toEqual({ kind: 'unreadable' });
    });
  });

  it('printStoredNoLine prints the not-reported line with the grant command', async () => {
    const { printStoredNoLine } = await import('../connect-consent.js');
    printStoredNoLine();
    expect(printed()).toEqual([
      '  Analytics from personal Claude subscriptions are not reported for this project — run: codemie proxy analytics consent grant',
    ]);
  });
});
