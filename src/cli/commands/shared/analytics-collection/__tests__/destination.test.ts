/**
 * The destination value and its spool segment.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const bg = vi.hoisted(() => ({
  coldStartTarget: vi.fn(),
  readConnectionRecord: vi.fn(),
  analyticsProjectOf: vi.fn(),
  resolveHookCredentials: vi.fn(),
  readState: vi.fn(),
  isDaemonAlive: vi.fn(),
}));
vi.mock('@/cli/commands/proxy/cold-start-target.js', () => ({ coldStartTarget: bg.coldStartTarget }));
vi.mock('@/cli/commands/proxy/daemon-manager.js', () => ({
  readConnectionRecord: bg.readConnectionRecord,
  readState: bg.readState,
  isDaemonAlive: bg.isDaemonAlive,
}));
vi.mock('@/utils/config.js', () => ({ ConfigLoader: { analyticsProjectOf: bg.analyticsProjectOf } }));
vi.mock('@/agents/core/hook-credentials.js', () => ({ resolveHookCredentials: bg.resolveHookCredentials }));

const destinationModule = await import('../destination.js');
const { writeLocalFolderDestination, writeStoredDestination } = await import('../stored-destination.js');

const { destinationFromEnv, spoolSegment, backgroundDestination, codemieDestination } = destinationModule;

describe('backgroundDestination', () => {
  let home: string;
  let prev: string | undefined;
  const stored = {
    project: 'Stored-P',
    environmentUrl: 'https://codemie.example.com/code-assistant-api',
    owner: 'dev@example.com',
    loginUrl: 'https://codemie.example.com',
  };

  beforeEach(() => {
    vi.clearAllMocks();
    home = mkdtempSync(join(tmpdir(), 'bg-dest-'));
    prev = process.env.CODEMIE_HOME;
    process.env.CODEMIE_HOME = join(home, '.codemie');
    mkdirSync(process.env.CODEMIE_HOME, { recursive: true });
    bg.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'work' });
    bg.readConnectionRecord.mockResolvedValue({ version: 1, profile: 'work', updatedAt: 'x' });
    bg.analyticsProjectOf.mockResolvedValue('Profile-P');
    bg.resolveHookCredentials.mockResolvedValue({ cookies: {}, apiUrl: 'https://profile.example.com/api', email: 'profile@example.com' });
  });

  afterEach(() => {
    if (prev === undefined) delete process.env.CODEMIE_HOME;
    else process.env.CODEMIE_HOME = prev;
    rmSync(home, { recursive: true, force: true });
  });

  it('a stored destination answers by value: the profile, the daemon target and the folder are never read (AC1, AC16)', async () => {
    await writeStoredDestination(stored);
    const expected = { project: 'Stored-P', environmentUrl: stored.environmentUrl, owner: 'dev@example.com', source: 'background' };
    expect(await backgroundDestination()).toEqual(expected);

    // The profile edited to another project and environment, or deleted, or another folder's target: same answer.
    bg.analyticsProjectOf.mockResolvedValue('Edited-P');
    bg.coldStartTarget.mockResolvedValue({ kind: 'state', profile: 'other', state: {} });
    expect(await backgroundDestination()).toEqual(expected);
    bg.analyticsProjectOf.mockRejectedValue(new Error('profile gone'));
    bg.coldStartTarget.mockResolvedValue(undefined);
    bg.readConnectionRecord.mockResolvedValue(null);
    expect(await backgroundDestination()).toEqual(expected);

    expect(bg.coldStartTarget).not.toHaveBeenCalled();
    expect(bg.analyticsProjectOf).not.toHaveBeenCalled();
    expect(bg.resolveHookCredentials).not.toHaveBeenCalled();
  });

  it("with a connection record and none stored, answers from the recorded profile, as before the upgrade (AC18)", async () => {
    expect(await backgroundDestination()).toEqual({
      project: 'Profile-P',
      environmentUrl: 'https://profile.example.com/api',
      owner: 'profile@example.com',
      source: 'background',
    });
    expect(bg.analyticsProjectOf).toHaveBeenCalledWith('work');
  });

  it("AC2 home (connection record, no stored destination): built from the recorded profile's project, environment and owner", async () => {
    bg.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'recorded' });
    bg.analyticsProjectOf.mockImplementation(async (name: string) => (name === 'recorded' ? 'Recorded-P' : undefined));
    bg.resolveHookCredentials.mockResolvedValue({ cookies: {}, apiUrl: 'https://recorded.example.com/api', email: 'owner@example.com' });
    expect(await backgroundDestination()).toEqual({
      project: 'Recorded-P',
      environmentUrl: 'https://recorded.example.com/api',
      owner: 'owner@example.com',
      source: 'background',
    });
    expect(bg.resolveHookCredentials).toHaveBeenCalledWith({ recordedProfile: true });
  });

  it('AC2 home with a login whose email is only in its identity token: the owner is that claim, as the stamp keys it', async () => {
    bg.coldStartTarget.mockResolvedValue({ kind: 'record', profile: 'recorded' });
    bg.analyticsProjectOf.mockResolvedValue('Recorded-P');
    const claims = Buffer.from(JSON.stringify({ email: 'claim@example.com' })).toString('base64url');
    bg.resolveHookCredentials.mockResolvedValue({ cookies: {}, apiUrl: 'https://recorded.example.com/api', identityToken: `e30.${claims}.sig` });
    expect(await backgroundDestination()).toEqual(expect.objectContaining({ owner: 'claim@example.com' }));
  });

  it('with neither a connection record nor a stored destination, there is none and no folder lookup is made', async () => {
    bg.readConnectionRecord.mockResolvedValue(null);
    expect(await backgroundDestination()).toBeNull();
    expect(bg.coldStartTarget).not.toHaveBeenCalled();
    expect(bg.analyticsProjectOf).not.toHaveBeenCalled();
  });

  it('a local-folder record is none, though a connection record and a daemon state with an upstream exist', async () => {
    await writeLocalFolderDestination();
    bg.readState.mockResolvedValue({ profile: 'work', targetUrl: 'https://profile.example.com/api' });
    bg.isDaemonAlive.mockResolvedValue(true);

    expect(await backgroundDestination()).toBeNull();
  });

  it('a local-folder record: codemieDestination takes no connection record', async () => {
    bg.readState.mockResolvedValue(null);

    expect(await codemieDestination({ kind: 'local-folder' })).toBeNull();
    expect(await codemieDestination({ kind: 'none' })).toEqual({ kind: 'profile', profile: 'work', targetUrl: '' });
  });

  it('an unreadable stored destination is none: never the recorded-profile fallback', async () => {
    writeFileSync(join(process.env.CODEMIE_HOME as string, 'background-destination.json'), '{not json');
    expect(await backgroundDestination()).toBeNull();
    expect(bg.coldStartTarget).not.toHaveBeenCalled();
    expect(bg.analyticsProjectOf).not.toHaveBeenCalled();
  });
});

describe('destinationFromEnv', () => {
  it('is null when the intake url or the key is absent', () => {
    expect(destinationFromEnv({ CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:1' })).toBeNull();
    expect(destinationFromEnv({ CODEMIE_SESSION_ANALYTICS_KEY: 'k' })).toBeNull();
    expect(destinationFromEnv({})).toBeNull();
  });

  it('leaves the project, address and owner empty when the launch did not set them', () => {
    const d = destinationFromEnv({ CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:1', CODEMIE_SESSION_ANALYTICS_KEY: 'k' });
    expect(d).toMatchObject({ project: '', environmentUrl: '', owner: '', source: 'session-proxy' });
  });

  it('carries no credential: the intake url and launch key are a separate value (CR-020)', () => {
    const env = { CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:1', CODEMIE_SESSION_ANALYTICS_KEY: 'FAKE-KEY' };
    expect(JSON.stringify(destinationFromEnv(env))).not.toContain('FAKE-KEY');
    const intakeFromEnv = (destinationModule as unknown as { intakeFromEnv?: (e: NodeJS.ProcessEnv) => unknown }).intakeFromEnv;
    expect(intakeFromEnv?.(env)).toEqual({ url: 'http://127.0.0.1:1', key: 'FAKE-KEY' });
    expect(intakeFromEnv?.({ ...env, CODEMIE_SESSION_ANALYTICS_OFF: 'jwt' })).toBeNull();
    expect(intakeFromEnv?.({ CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:1' })).toBeNull();
  });

  it('reads the environment from CODEMIE_SESSION_ANALYTICS_ENV_URL first, then CODEMIE_SYNC_API_URL', () => {
    const intake = { CODEMIE_SESSION_ANALYTICS_URL: 'http://127.0.0.1:1', CODEMIE_SESSION_ANALYTICS_KEY: 'k' };
    expect(
      destinationFromEnv({
        ...intake,
        CODEMIE_URL: 'https://codemie.example.com',
        CODEMIE_SESSION_ANALYTICS_ENV_URL: 'https://codemie.example.com/code-assistant-api',
      })?.environmentUrl
    ).toBe('https://codemie.example.com/code-assistant-api');
    expect(
      destinationFromEnv({
        ...intake,
        CODEMIE_SESSION_ANALYTICS_ENV_URL: 'https://codemie.example.com/code-assistant-api',
        CODEMIE_SYNC_API_URL: 'https://other.example.com/api',
      })?.environmentUrl
    ).toBe('https://codemie.example.com/code-assistant-api');
    expect(destinationFromEnv({ ...intake, CODEMIE_SYNC_API_URL: 'https://other.example.com/api' })?.environmentUrl).toBe(
      'https://other.example.com/api'
    );
    expect(
      destinationFromEnv({ ...intake, CODEMIE_SESSION_ANALYTICS_ENV_URL: ' ', CODEMIE_SYNC_API_URL: 'https://other.example.com/api' })
        ?.environmentUrl
    ).toBe('https://other.example.com/api');
  });
});

describe('spoolSegment', () => {
  const pair = (environmentUrl: string, owner: string) => ({ environmentUrl, owner });
  const cases: Array<[string, string]> = [
    ['https://env.example/code-assistant-api', 'dev@example.invalid'],
    ['https://env.example/../x', '../../etc/passwd'],
    ['https://env.example/a\\b', 'a/b'],
    ['', ''],
    ['.', '..'],
    ['https://пример.рф/апи', 'разработчик@пример.рф'],
    ['https://env.example/' + 'a'.repeat(5000), 'o'.repeat(5000)],
  ];

  it.each(cases)('is a filename-safe segment for %s / %s', (url, owner) => {
    const segment = spoolSegment(pair(url, owner));
    expect(segment).toMatch(/^[A-Za-z0-9._-]+$/);
    expect(segment).not.toMatch(/^\.+$/);
    expect(segment.length).toBeLessThanOrEqual(120);
  });

  it('is deterministic and tells every distinct pair apart', () => {
    const segments = cases.map(([u, o]) => spoolSegment(pair(u, o)));
    expect(new Set(segments).size).toBe(cases.length);
    expect(spoolSegment(pair('a', 'b'))).toBe(spoolSegment(pair('a', 'b')));
    // Same readable text after sanitising, different exact pair.
    expect(spoolSegment(pair('a/b', 'c'))).not.toBe(spoolSegment(pair('a-b', 'c')));
    expect(spoolSegment(pair('a', 'bc'))).not.toBe(spoolSegment(pair('ab', 'c')));
  });

  it('names the segment by the hash alone: no part of the owner email or the host (CR-021)', () => {
    const segment = spoolSegment(pair('https://env.example/code-assistant-api', 'dev@example.invalid'));
    expect(segment).toMatch(/^dest-[0-9a-f]{32}$/);
  });

  it('hashes the canonical pair: a trailing slash, host case or owner case is the same segment (CR-022)', () => {
    const canonical = spoolSegment(pair('https://env.example/code-assistant-api', 'dev@example.invalid'));
    expect(spoolSegment(pair('https://ENV.example/code-assistant-api/', ' Dev@Example.Invalid '))).toBe(canonical);
    expect(spoolSegment(pair('https://env.example:443//code-assistant-api', 'dev@example.invalid'))).toBe(canonical);
    expect(spoolSegment(pair('https://env.example/other-api', 'dev@example.invalid'))).not.toBe(canonical);
  });
});
