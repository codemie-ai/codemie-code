/**
 * Project-mode session lines: the spool root, every destination segment and the owner-pending queue, keyed by session
 * id, and their text rendering. Real spool, queue and stored-destination files in temp dirs; the daemon state, the
 * signed-in identity, the evidence record and the stop marker are stand-ins.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { SessionLine, SessionReport } from '../session-state.js';

const m = vi.hoisted(() => ({
  daemon: { running: false, state: null } as { running: boolean; state: { version?: string } | null },
  older: false,
  identity: { api_identity: 'api', owner_hash: 'owner' } as { api_identity: string; owner_hash: string } | null,
  records: new Map<string, string>(),
  stops: new Map<string, string>(),
  storedThrows: false,
  identityCalls: [] as unknown[][],
  profiles: [] as { name: string; profile: { provider?: string; baseUrl?: string; codeMieUrl?: string } }[],
  /** The resolved configuration of a profile, as connect loads it; defaults to the raw profile record. */
  resolved: new Map<string, { provider?: string; baseUrl?: string; codeMieUrl?: string; codeMieProject?: string }>(),
  analyticsProject: 'P' as string | undefined,
  /** Whether a login usable for the stored destination is signed in (the hook's own lookup). */
  signedIn: false,
  credentialCalls: 0,
}));

vi.mock('@/agents/core/hook-credentials.js', () => ({
  resolveHookCredentials: async () => {
    m.credentialCalls += 1;
    return m.signedIn ? ({} as never) : null;
  },
}));

// The profiles this folder sees and their resolved configuration, for the check of the profile a held batch names.
vi.mock('@/utils/config.js', async (orig) => {
  const actual = await orig<typeof import('@/utils/config.js')>();
  class ConfigLoader extends actual.ConfigLoader {
    static override async listProfiles(): Promise<never> {
      return m.profiles as never;
    }
    static override async load(_dir?: string, overrides?: { name?: string }): Promise<never> {
      const name = overrides?.name ?? '';
      return { name, ...(m.resolved.get(name) ?? m.profiles.find((p) => p.name === name)?.profile) } as never;
    }
    static override async analyticsProjectOf(): Promise<string | undefined> {
      return m.analyticsProject;
    }
  }
  return { ...actual, ConfigLoader };
});

vi.mock('@/cli/commands/shared/analytics-collection/stored-destination.js', async (orig) => {
  const actual = await orig<typeof import('@/cli/commands/shared/analytics-collection/stored-destination.js')>();
  return {
    ...actual,
    readStoredDestination: async () => {
      if (m.storedThrows) throw new Error('stored destination unreadable');
      return actual.readStoredDestination();
    },
  };
});

vi.mock('@/utils/logger.js', () => ({ logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));
vi.mock('../daemon-manager.js', () => ({
  readDaemonStatus: vi.fn(async () => m.daemon),
  isOlderVersionDaemon: vi.fn(async () => m.older),
}));
vi.mock('@/agents/core/evidence/hook-identity.js', () => ({
  currentEvidenceIdentity: async (...args: unknown[]) => {
    m.identityCalls.push(args);
    return m.identity;
  },
}));
vi.mock('@/agents/core/evidence/record-store.js', async (orig) => ({
  ...(await orig<typeof import('@/agents/core/evidence/record-store.js')>()),
  readRecord: async (key: string) => {
    const project = m.records.get(key);
    return project === undefined ? undefined : { kind: 'existing', record: { project } };
  },
}));
vi.mock('@/agents/core/evidence/stop-marker.js', async (orig) => ({
  ...(await orig<typeof import('@/agents/core/evidence/stop-marker.js')>()),
  stopReason: async (key: string) => m.stops.get(key),
}));

const STORED = { project: 'Stored Proj', environmentUrl: 'https://stored.example.com', owner: 'me@example.com', loginUrl: 'https://login.example.com' };
const OTHER = { project: 'Other Proj', environmentUrl: 'https://other.example.com', owner: 'b@example.com' };

let base = '';
let home = '';

async function mod() {
  const lines = await import('../session-lines.js');
  const { spoolSegment, NO_DESTINATION_HOLD } = await import('@/cli/commands/shared/analytics-collection/destination.js');
  const { enqueuePendingOwner } = await import('@/agents/core/evidence/owner-pending.js');
  const { recordKey } = await import('@/agents/core/evidence/record-store.js');
  return { ...lines, spoolSegment, NO_DESTINATION_HOLD, enqueuePendingOwner, recordKey };
}

/** A spool session with `unsent` unsent hook bytes, at the root or inside `segment`, with a patched status. */
async function spoolSession(id: string, opts: { segment?: string; unsent?: number; status?: Record<string, unknown>; record?: typeof OTHER } = {}): Promise<void> {
  const dir = opts.segment ? join(base, opts.segment) : base;
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, `${id}.hooks.ndjson`), 'x'.repeat(10));
  const { createStatus } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/session-status.js');
  const status = { ...createStatus(), ...opts.status };
  status.cursors = { ...status.cursors, hooks: 10 - (opts.unsent ?? 10) };
  await writeFile(join(dir, `${id}.status`), JSON.stringify(status));
  if (opts.record) await writeFile(join(base, `${id}.destination.json`), JSON.stringify(opts.record));
}

async function pending(id: string, fp: string, project?: string | number): Promise<void> {
  const { enqueuePendingOwner } = await mod();
  const ok = await enqueuePendingOwner({
    fp, agentName: 'claude-code-otlp', api_identity: 'api', session_id: id,
    fields: { ...(project !== undefined && { project }), project_source: 'profile' } as never, events: [{ n: 1 }],
  });
  expect(ok).toBe(true);
}

async function storeDestination(): Promise<void> {
  await writeFile(join(home, 'background-destination.json'), JSON.stringify({ version: 1, ...STORED, savedAt: 1 }));
}

const byId = (report: SessionReport): Record<string, SessionLine> => Object.fromEntries(report.lines.map((l) => [l.id, l]));

describe('projectSessionLines', () => {
  beforeEach(async () => {
    vi.resetModules();
    base = await mkdtemp(join(tmpdir(), 'session-lines-spool-'));
    home = await mkdtemp(join(tmpdir(), 'session-lines-home-'));
    vi.stubEnv('CODEMIE_HOME', home);
    m.daemon = { running: false, state: null };
    m.older = false;
    m.identity = { api_identity: 'api', owner_hash: 'owner' };
    m.records.clear();
    m.stops.clear();
    m.storedThrows = false;
    m.identityCalls = [];
    m.profiles = [];
    m.resolved.clear();
    m.analyticsProject = 'P';
    m.signedIn = false;
    m.credentialCalls = 0;
    const { useSpoolRoot } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/spool-paths.js');
    useSpoolRoot(base);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    await rm(base, { recursive: true, force: true });
    await rm(home, { recursive: true, force: true });
  });

  it('lists a root session, a segment session and a pending entry, waiting first', async () => {
    const { projectSessionLines, spoolSegment, NO_DESTINATION_HOLD } = await mod();
    await storeDestination();
    await spoolSession('root-1');
    await spoolSession('seg-1', { segment: spoolSegment(OTHER), record: OTHER });
    await pending('pend-1', NO_DESTINATION_HOLD);
    const report = await projectSessionLines();
    expect(report.olderDaemon).toBe(false);
    expect(report.lines.map((l) => l.id)).toEqual(['pend-1', 'root-1', 'seg-1']);
    const lines = byId(report);
    // Held with no destination while one is stored: the stored destination's daemon sends it once its owner signs in.
    expect(lines['pend-1']).toMatchObject({ mode: 'project', state: 'waiting_login', command: `codemie profile login --url ${STORED.loginUrl}`, owner: STORED.owner });
    expect(lines['root-1']).toMatchObject({ environment: STORED.environmentUrl, environmentIsCurrent: true, state: 'not_sent' });
    expect(lines['seg-1']).toMatchObject({ project: OTHER.project, environment: OTHER.environmentUrl, state: 'not_sent' });
    expect(lines['seg-1'].environmentIsCurrent).toBeUndefined();
  });

  it('gives a batch held with no destination proxy start, named for the owner, once the owner is already signed in', async () => {
    const { projectSessionLines, NO_DESTINATION_HOLD } = await mod();
    await storeDestination();
    m.signedIn = true;
    await pending('pend-1', NO_DESTINATION_HOLD);
    const [line] = (await projectSessionLines()).lines;
    // The sign-in would leave a stopped proxy stopped, and connect without a target starts nothing: start does.
    expect(line).toMatchObject({ state: 'waiting_login', command: 'codemie proxy start', owner: STORED.owner });
    expect(line.action).toContain(`once it runs on ${STORED.owner}'s login`);
    expect(m.credentialCalls).toBe(1);
  });

  it('does not look up the login when no batch is held with no destination', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('signin', spoolSegment(STORED));
    await projectSessionLines();
    expect(m.credentialCalls).toBe(0);
  });

  it('looks up the recorded profile\'s login, so a stopped proxy reads the account consent grant wrote for (EPMCDME-17925)', async () => {
    const { projectSessionLines } = await mod();
    await projectSessionLines();
    expect(m.identityCalls).toEqual([[null, { recordedProfile: true }]]);
  });

  it('answers one line with the queue state for a session in both the queue and the spool', async () => {
    const { projectSessionLines, NO_DESTINATION_HOLD } = await mod();
    await spoolSession('both', { status: { holds: { session: { reason: 'stamp_invalid', since: 1 } } } });
    await pending('both', NO_DESTINATION_HOLD);
    const report = await projectSessionLines();
    expect(report.lines).toHaveLength(1);
    expect(report.lines[0]).toMatchObject({ id: 'both', state: 'waiting_login', command: 'codemie proxy connect' });
  });

  it('gives a pending entry under the stored segment the sign-in command', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('signin', spoolSegment(STORED));
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'waiting_login', command: `codemie profile login --url ${STORED.loginUrl}`, environment: STORED.environmentUrl });
  });

  it('a pending entry held for an earlier destination: not sent, no connect command, the retention action (EPMCDME-18451)', async () => {
    const { projectSessionLines, renderSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('earlier', spoolSegment({ environmentUrl: STORED.environmentUrl, owner: 'a@example.com' }));
    const report = await projectSessionLines();
    const [line] = report.lines;
    expect(line).toMatchObject({ state: 'not_sent', reason: 'earlier_destination' });
    expect(line.command).toBeUndefined();
    expect(line.action).toContain('earlier account or destination');
    expect(line.action).toContain('24h');
    const [text] = renderSessionLines(report, { doctor: false });
    expect(text).not.toContain('codemie proxy connect');
    expect(text).toContain('Not sent yet — held for an earlier account or destination');
  });

  it('a pending entry under the stored segment names the stored owner, on the line and in the doctor text (EPMCDME-18451)', async () => {
    const { projectSessionLines, renderSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('owned', spoolSegment(STORED));
    const report = await projectSessionLines();
    const [line] = report.lines;
    expect(line).toMatchObject({ state: 'waiting_login', command: `codemie profile login --url ${STORED.loginUrl}`, owner: STORED.owner });
    const [text] = renderSessionLines(report, { doctor: true });
    expect(text).toContain(`Waiting for login — run: codemie profile login --url ${STORED.loginUrl} (held for ${STORED.owner}: sign in as ${STORED.owner}; dropped 24h after it was held otherwise)`);
  });

  /** An earlier owner's entry for `env`, held with hook-time profile `profile` (as the hook writes it). */
  async function earlierOwnerEntry(id: string, profile: string, env = 'https://e1.example.com/code-assistant-api'): Promise<void> {
    const { spoolSegment, enqueuePendingOwner } = await mod();
    const earlier = { environmentUrl: env, owner: 'u1@example.test' };
    expect(await enqueuePendingOwner({
      fp: spoolSegment(earlier), agentName: 'claude-code-otlp', api_identity: env, session_id: id, owner: earlier.owner,
      fields: { project: 'P', project_source: 'profile', profile } as never, events: [{ n: 1 }],
    })).toBe(true);
  }

  it('a pending entry held for an earlier owner names that owner and the connect command for its agent and profile (EPMCDME-18451)', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await storeDestination();
    m.profiles = [{ name: 'p1', profile: { provider: 'ai-run-sso', codeMieUrl: 'https://e1.example.com' } }];
    await earlierOwnerEntry('earlier-owner', 'p1');
    const report = await projectSessionLines();
    const [line] = report.lines;
    expect(line).toMatchObject({
      state: 'not_sent',
      reason: 'earlier_destination',
      command: 'codemie proxy connect --claude-otlp --profile p1',
      owner: 'u1@example.test',
      environment: null,
    });
    const [text] = renderSessionLines(report, { doctor: true });
    expect(text).toContain('Not sent yet — run: codemie proxy connect --claude-otlp --profile p1 (held for u1@example.test: sign in as u1@example.test and run the command, or it is deleted 24h after it was held)');
  });

  it.each([
    ['not SSO-backed (a native session\'s active profile)', [{ name: 'bedrock', profile: { provider: 'bedrock', baseUrl: 'https://e1.example.com' } }], 'bedrock'],
    ['of another environment', [{ name: 'p2', profile: { provider: 'ai-run-sso', codeMieUrl: 'https://e2.example.com' } }], 'p2'],
    ['not seen from this folder', [], 'p1'],
  ])('an earlier owner\'s batch whose profile is %s gets no command, only the account and environment (EPMCDME-18451)', async (_label, profiles, profile) => {
    const { projectSessionLines } = await mod();
    await storeDestination();
    m.profiles = profiles;
    await earlierOwnerEntry('earlier-guess', profile);
    const [line] = (await projectSessionLines()).lines;
    expect(line.command).toBeUndefined();
    expect(line).toMatchObject({ state: 'not_sent', reason: 'earlier_destination', owner: 'u1@example.test' });
    expect(line.action).toBe('held for u1@example.test on https://e1.example.com/code-assistant-api: sign in as u1@example.test and run codemie proxy connect --claude-otlp --profile with a profile signed in to https://e1.example.com/code-assistant-api, or it is deleted 24h after it was held');
  });

  it('the profile check uses the resolved configuration: an inherited CodeMie address of another environment gives no command', async () => {
    const { projectSessionLines } = await mod();
    await storeDestination();
    m.profiles = [{ name: 'p1', profile: { provider: 'ai-run-sso', baseUrl: 'https://e1.example.com' } }];
    m.resolved.set('p1', { provider: 'ai-run-sso', baseUrl: 'https://e1.example.com', codeMieUrl: 'https://e2.example.com' });
    await earlierOwnerEntry('inherited', 'p1');
    const [line] = (await projectSessionLines()).lines;
    expect(line.command).toBeUndefined();
  });

  it('a profile with no CodeMie project gives no command (connect stops without one)', async () => {
    const { projectSessionLines } = await mod();
    await storeDestination();
    m.profiles = [{ name: 'p1', profile: { provider: 'ai-run-sso', codeMieUrl: 'https://e1.example.com' } }];
    m.analyticsProject = undefined;
    await earlierOwnerEntry('no-project', 'p1');
    const [line] = (await projectSessionLines()).lines;
    expect(line.command).toBeUndefined();
  });

  it("a batch under another account's login does not hide a batch of the session a command releases (EPMCDME-18451)", async () => {
    const { projectSessionLines, enqueuePendingOwner } = await mod();
    await storeDestination();
    m.profiles = [{ name: 'p1', profile: { provider: 'ai-run-sso', codeMieUrl: 'https://e1.example.com' } }];
    expect(await enqueuePendingOwner({
      fp: 'ab'.repeat(32), agentName: 'claude-code-otlp', api_identity: 'api', session_id: 'both', owner: 'u1@example.test',
      fields: { project_source: 'profile' } as never, events: [{ n: 1 }], undelivered: true,
    })).toBe(true);
    await earlierOwnerEntry('both', 'p1');
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ reason: 'earlier_destination', command: 'codemie proxy connect --claude-otlp --profile p1' });
  });

  it('a batch held with no destination while one is stored is named for its owner, with the sign-in (EPMCDME-18451)', async () => {
    const { projectSessionLines, NO_DESTINATION_HOLD } = await mod();
    await storeDestination();
    await pending('unbound', NO_DESTINATION_HOLD);
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'waiting_login', command: `codemie profile login --url ${STORED.loginUrl}`, owner: STORED.owner });
  });

  it('a session with an ownerless batch first and a later one naming its owner reports the later one (EPMCDME-18451)', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('mixed', spoolSegment({ environmentUrl: 'https://e1.example.com/code-assistant-api', owner: 'u1@example.test' }));
    await earlierOwnerEntry('mixed', 'none');
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ reason: 'earlier_destination', owner: 'u1@example.test' });
  });

  it('a hold for another destination names the owner its entry records (EPMCDME-18451)', async () => {
    const { projectSessionLines, spoolSegment, enqueuePendingOwner } = await mod();
    await storeDestination();
    await writeFile(join(base, 'other-owner.destination.json'), JSON.stringify(OTHER));
    expect(await enqueuePendingOwner({
      fp: spoolSegment(OTHER), agentName: 'claude-code-otlp', api_identity: 'api', session_id: 'other-owner', owner: OTHER.owner,
      fields: { project_source: 'profile' } as never, events: [{ n: 1 }],
    })).toBe(true);
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ reason: 'other_destination', owner: OTHER.owner });
    expect(line.action).toContain(`held for ${OTHER.owner}, another destination's owner`);
    // How to restore that destination: no profile of this folder reaches it, so the environment is named.
    expect(line.action).toContain(`(sign in as ${OTHER.owner} and run codemie proxy connect --claude-otlp --profile with a profile signed in to ${OTHER.environmentUrl})`);
  });

  it("a batch held under an earlier account's login is not shown as waiting for connect (EPMCDME-18451)", async () => {
    const { projectSessionLines, enqueuePendingOwner } = await mod();
    await storeDestination();
    expect(await enqueuePendingOwner({
      fp: 'ab'.repeat(32), agentName: 'claude-code-otlp', api_identity: 'api', session_id: 'login-held', owner: 'u1@example.test',
      fields: { project_source: 'profile' } as never, events: [{ n: 1 }], undelivered: true,
    })).toBe(true);
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'not_sent', reason: 'earlier_login', owner: 'u1@example.test' });
    expect(line.command).toBeUndefined();
  });

  it("a batch held under the owner's own login: proxy start while a login is signed in, not waiting once none is (EPMCDME-18451)", async () => {
    const { projectSessionLines, enqueuePendingOwner } = await mod();
    await storeDestination();
    expect(await enqueuePendingOwner({
      fp: 'cd'.repeat(32), agentName: 'claude-code-otlp', api_identity: 'api', session_id: 'own-login', owner: STORED.owner,
      fields: { project_source: 'profile' } as never, events: [{ n: 1 }], undelivered: true,
    })).toBe(true);
    m.signedIn = true;
    expect((await projectSessionLines()).lines[0]).toMatchObject({ state: 'waiting_login', command: 'codemie proxy start', owner: STORED.owner });
    m.signedIn = false;
    const [gone] = (await projectSessionLines()).lines;
    expect(gone).toMatchObject({ state: 'not_sent', reason: 'earlier_login', owner: STORED.owner });
    expect(gone.command).toBeUndefined();
    expect(m.credentialCalls).toBe(2);
  });

  it('an earlier-destination pending entry without a record names no environment, not the current one', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('earlier-env', spoolSegment(OTHER));
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'not_sent', reason: 'earlier_destination', environment: null });
    expect(line.environmentIsCurrent).toBeUndefined();
  });

  it('root spool data held for an earlier destination is not labelled as the current destination', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await spoolSession('earlier-root');
    await pending('earlier-root', spoolSegment(OTHER));
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'not_sent', reason: 'earlier_destination', environment: null });
    expect(line.environmentIsCurrent).toBeUndefined();
  });

  it('names the retention window the running daemon reports, not this shell\'s setting', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    vi.stubEnv('OTLP_HELD_RETENTION_MINUTES', '30');
    m.daemon = { running: true, state: { version: '1', heldRetentionMs: 90 * 60_000 } as never };
    await storeDestination();
    await pending('earlier-window', spoolSegment(OTHER));
    const [line] = (await projectSessionLines()).lines;
    expect(line.action).toContain('deleted 90m after');
  });

  it('names this shell\'s retention window when no running daemon reports one', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    vi.stubEnv('OTLP_HELD_RETENTION_MINUTES', '30');
    await storeDestination();
    await pending('earlier-local', spoolSegment(OTHER));
    const [line] = (await projectSessionLines()).lines;
    expect(line.action).toContain('deleted 30m after');
  });

  it('a hold for another destination the session record names gives that environment\'s sign-in, not the deletion notice', async () => {
    const { projectSessionLines, renderSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await writeFile(join(base, 'proxy-held.destination.json'), JSON.stringify(OTHER));
    await pending('proxy-held', spoolSegment(OTHER));
    const report = await projectSessionLines();
    const [line] = report.lines;
    expect(line).toMatchObject({
      state: 'not_sent',
      reason: 'other_destination',
      command: `codemie profile login --url ${OTHER.environmentUrl}`,
      environment: OTHER.environmentUrl,
    });
    expect(line.environmentIsCurrent).toBeUndefined();
    // Status says when the sign-in works, not only doctor: an earlier background destination is sent only once restored.
    const [text] = renderSessionLines(report, { doctor: false });
    // The record names the destination, so its owner is named even for an entry that does not record one.
    expect(text).toContain(`Not sent yet — run: codemie profile login --url ${OTHER.environmentUrl} (held for ${OTHER.owner}, another destination's owner:`);
    expect(text).toContain('the current background destination cannot, unless that destination is restored');
  });

  it('the other destination\'s sign-in keeps the deployment path of its API address', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    const underPath = { ...OTHER, environmentUrl: 'https://other.example.com/team/code-assistant-api' };
    await storeDestination();
    await writeFile(join(base, 'path-held.destination.json'), JSON.stringify(underPath));
    await pending('path-held', spoolSegment(underPath));
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ reason: 'other_destination', command: 'codemie profile login --url https://other.example.com/team' });
  });

  it('a session held under an earlier destination and the stored one shows the stored destination\'s sign-in', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await pending('both-holds', spoolSegment(OTHER));
    await pending('both-holds', spoolSegment(STORED));
    const report = await projectSessionLines();
    expect(report.lines).toHaveLength(1);
    expect(report.lines[0]).toMatchObject({ state: 'waiting_login', command: `codemie profile login --url ${STORED.loginUrl}` });
  });

  it('a pending entry bound to a login fingerprint keeps the connect command', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await storeDestination();
    await pending('fp-held', 'a1b2c3d4e5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f90');
    const report = await projectSessionLines();
    expect(report.lines[0]).toMatchObject({ state: 'waiting_login', command: 'codemie proxy connect' });
    expect(renderSessionLines(report, { doctor: false })[0]).toContain('Waiting for login — run: codemie proxy connect');
  });

  it('without a stored destination a segment-bound pending entry keeps the connect command', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await pending('no-stored', spoolSegment(OTHER));
    const [line] = (await projectSessionLines()).lines;
    expect(line).toMatchObject({ state: 'waiting_login', command: 'codemie proxy connect' });
    expect(line.action).toBeUndefined();
  });

  it('falls back record, status project, evidence record, pending project, then unknown', async () => {
    const { projectSessionLines, recordKey, NO_DESTINATION_HOLD } = await mod();
    await spoolSession('a', { status: { project: 'Status A' }, record: OTHER });
    await spoolSession('b', { status: { project: 'Status B' } });
    m.records.set(recordKey('api', 'owner', 'b'), 'Evidence B');
    await spoolSession('c');
    m.records.set(recordKey('api', 'owner', 'c'), 'Evidence C');
    await pending('d', NO_DESTINATION_HOLD, 'Pending D');
    await spoolSession('e');
    const lines = byId(await projectSessionLines());
    expect(lines.a.project).toBe(OTHER.project);
    expect(lines.b.project).toBe('Status B');
    expect(lines.c.project).toBe('Evidence C');
    expect(lines.d.project).toBe('Pending D');
    expect(lines.e.project).toBeNull();
  });

  it('names the environment of the stored segment, and none for another segment without a record', async () => {
    const { projectSessionLines, spoolSegment } = await mod();
    await storeDestination();
    await spoolSession('stored-seg', { segment: spoolSegment(STORED) });
    await spoolSession('other-seg', { segment: spoolSegment(OTHER) });
    const lines = byId(await projectSessionLines());
    expect(lines['stored-seg']).toMatchObject({ environment: STORED.environmentUrl });
    expect(lines['stored-seg'].environmentIsCurrent).toBeUndefined();
    expect(lines['other-seg'].environment).toBeNull();
  });

  it('answers the last delivery as an ISO time, or null without one', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await spoolSession('sent', { status: { lastDeliveryAt: 1_800_000_000_000 } });
    await spoolSession('never');
    const report = await projectSessionLines();
    const lines = byId(report);
    expect(lines.sent.lastDeliveryAt).toBe(new Date(1_800_000_000_000).toISOString());
    expect(lines.never.lastDeliveryAt).toBeNull();
    const text = renderSessionLines({ ...report, lines: [lines.never] }, { doctor: false });
    expect(text[0]).toContain('no delivery recorded');
  });

  it('with an older daemon: olderDaemon, no last delivery, the state command kept', async () => {
    const { projectSessionLines, renderSessionLines, spoolSegment } = await mod();
    m.daemon = { running: true, state: { version: '0.0.1' } };
    m.older = true;
    await storeDestination();
    await spoolSession('sent', { status: { lastDeliveryAt: 1_800_000_000_000 } });
    await pending('signin', spoolSegment(STORED));
    const report = await projectSessionLines();
    expect(report.olderDaemon).toBe(true);
    expect(report.lines.every((l) => l.lastDeliveryAt === null)).toBe(true);
    expect(byId(report).signin.command).toBe(`codemie profile login --url ${STORED.loginUrl}`);
    expect(Object.keys(byId(report).sent).sort()).toEqual(['environment', 'environmentIsCurrent', 'id', 'lastDeliveryAt', 'mode', 'project', 'state']);
    for (const line of renderSessionLines(report, { doctor: false })) {
      expect(line).toContain('unknown (codemie proxy restart)');
      expect(line).not.toContain('no delivery recorded');
    }
  });

  it('reads the stop code of a publication stop under the signed-in account', async () => {
    const { projectSessionLines, recordKey } = await mod();
    const stopped = { holds: { session: { reason: 'publication_stopped', since: 1 } } };
    await spoolSession('rejected', { status: stopped });
    await spoolSession('unreadable', { status: stopped });
    m.stops.set(recordKey('api', 'owner', 'rejected'), 'consent_invalid');
    const lines = byId(await projectSessionLines());
    expect(lines.rejected).toMatchObject({ state: 'rejected', reason: 'consent_invalid' });
    expect(lines.unreadable).toMatchObject({ state: 'not_sent', reason: 'publication_stopped' });
  });

  it('lists a session the spool still holds with nothing unsent: no state, with its last delivery', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await spoolSession('drained', { unsent: 0, status: { lastDeliveryAt: 1_800_000_000_000 } });
    const report = await projectSessionLines();
    expect(report.lines).toHaveLength(1);
    expect(report.lines[0]).toMatchObject({ id: 'drained', state: null, lastDeliveryAt: new Date(1_800_000_000_000).toISOString() });
    const [text] = renderSessionLines(report, { doctor: false });
    expect(text).toContain(`last delivery ${new Date(1_800_000_000_000).toISOString()}`);
    expect(text).toContain('no state');
  });

  it('status and doctor both print the resend step of a session waiting for consent', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await spoolSession('consent', { status: { holds: { session: { reason: 'work_consent_required', since: 1 } } } });
    const report = await projectSessionLines();
    for (const doctor of [true, false]) {
      expect(renderSessionLines(report, { doctor })[0]).toContain(
        'Waiting for consent — run: codemie proxy analytics consent grant, then codemie proxy analytics resend once a yes stands'
      );
    }
  });

  it('keeps the doctor detail beside the lines, never in them', async () => {
    const { projectSessionLines, renderSessionLines } = await mod();
    await spoolSession('mismatch', { status: { holds: { session: { reason: 'analytics_endpoint_mismatch', since: 1 } } } });
    const report = await projectSessionLines();
    expect(JSON.stringify(report.lines)).not.toContain('restart');
    expect(renderSessionLines(report, { doctor: true })[0]).toContain('codemie proxy restart');
    expect(renderSessionLines(report, { doctor: false })[0]).not.toContain('codemie proxy restart');
  });

  it('one malformed session does not empty the report: the others keep their lines and it is listed as not sent', async () => {
    const { projectSessionLines, NO_DESTINATION_HOLD } = await mod();
    await spoolSession('good');
    await pending('bad', NO_DESTINATION_HOLD, 42 as never);
    await spoolSession('far', { status: { lastDeliveryAt: 1e20 } });
    const report = await projectSessionLines();
    expect(report.failed).toBeUndefined();
    expect(report.lines.map((l) => l.id).sort()).toEqual(['bad', 'far', 'good']);
    const lines = byId(report);
    expect(lines.good).toMatchObject({ state: 'not_sent' });
    expect(lines.bad).toMatchObject({ state: 'waiting_login', project: null });
    expect(lines.far.lastDeliveryAt).toBeNull();
  });

  it('never rejects', async () => {
    const { projectSessionLines } = await mod();
    const dm = await import('../daemon-manager.js');
    vi.mocked(dm.readDaemonStatus).mockRejectedValueOnce(new Error('boom'));
    await spoolSession('x');
    await expect(projectSessionLines()).resolves.toMatchObject({ olderDaemon: false });
  });

  it('a read that fails is marked failed, and its message is logged as a sanitized argument', async () => {
    const { projectSessionLines } = await mod();
    const { logger } = await import('@/utils/logger.js');
    await spoolSession('x');
    m.storedThrows = true;
    expect(await projectSessionLines()).toEqual({ lines: [], olderDaemon: false, failed: true });
    const call = vi.mocked(logger.debug).mock.calls.find(([text]) => String(text).startsWith('[session-lines] unavailable'));
    expect(call?.[0]).toBe('[session-lines] unavailable');
    expect(call).toHaveLength(2);
  });

  it('projectSessionLine answers one session\'s line with the same state, without the owner lookup or the daemon check', async () => {
    const { projectSessionLine, spoolSegment, NO_DESTINATION_HOLD } = await mod();
    await spoolSession('consent', { segment: spoolSegment(OTHER), status: { holds: { session: { reason: 'work_consent_required', since: 1 } } } });
    await spoolSession('other', { status: { holds: { session: { reason: 'work_consent_required', since: 1 } } } });
    await pending('pend-1', NO_DESTINATION_HOLD);
    const dm = await import('../daemon-manager.js');
    vi.mocked(dm.readDaemonStatus).mockClear();
    expect(await projectSessionLine('consent')).toMatchObject({ id: 'consent', state: 'waiting_consent', reason: 'work_consent_required' });
    expect(await projectSessionLine('pend-1')).toMatchObject({ id: 'pend-1', state: 'waiting_login' });
    expect(await projectSessionLine('absent')).toBeUndefined();
    expect(m.identityCalls).toEqual([]);
    expect(m.credentialCalls).toBe(0);
    expect(dm.readDaemonStatus).not.toHaveBeenCalled();
  });

  it('projectSessionLine rejects when the queue cannot be read', async () => {
    const { projectSessionLine } = await mod();
    m.storedThrows = true;
    await expect(projectSessionLine('x')).rejects.toThrow();
  });
});

describe('renderSessionLines', () => {
  const line = (id: string, over: Partial<SessionLine> = {}): SessionLine => ({
    id, mode: 'project', project: null, environment: null, lastDeliveryAt: null, state: 'not_sent', ...over,
  });

  it('prints 50 lines, then how many more', async () => {
    const { renderSessionLines } = await import('../session-lines.js');
    const lines = Array.from({ length: 51 }, (_, i) => line(`s${i}`));
    const text = renderSessionLines({ lines, olderDaemon: false }, { doctor: false });
    expect(text).toHaveLength(51);
    expect(text[50]).toBe('… and 1 more');
  });

  it('prints the project, the environment marked current, the state and its command', async () => {
    const { renderSessionLines } = await import('../session-lines.js');
    const [text] = renderSessionLines(
      { lines: [line('s1', { project: 'P\u001b[31m', environment: 'https://e.example.com', environmentIsCurrent: true, state: 'waiting_login', command: 'codemie proxy connect' })], olderDaemon: false },
      { doctor: false }
    );
    expect(text).toContain('s1');
    expect(text).toContain('P[31m');
    expect(text).not.toContain('\u001b');
    expect(text).toContain('https://e.example.com (current destination)');
    expect(text).toContain('Waiting for login');
    expect(text).toContain('codemie proxy connect');
    const [unknown] = renderSessionLines({ lines: [line('s2')], olderDaemon: false }, { doctor: false });
    expect(unknown).toContain('unknown');
    expect(unknown).toContain('Not sent yet');
  });
});
