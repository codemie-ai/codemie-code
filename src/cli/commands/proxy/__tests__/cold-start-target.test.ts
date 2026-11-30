/**
 * coldStartTarget(): the one order (state → record → cwd) shared by the hook cold start,
 * the hook's credentials and the analytics-project resolver.
 * @group unit
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DaemonState } from '../daemon-manager.js';

const mocks = vi.hoisted(() => ({
  readState: vi.fn(),
  readConnectionRecord: vi.fn(),
  isDaemonAlive: vi.fn(),
  getActiveProfileName: vi.fn(),
}));

vi.mock('../daemon-manager.js', () => ({
  readState: mocks.readState,
  readConnectionRecord: mocks.readConnectionRecord,
  isDaemonAlive: mocks.isDaemonAlive,
}));
vi.mock('@/utils/config.js', () => ({
  ConfigLoader: { getActiveProfileName: mocks.getActiveProfileName },
}));

const { coldStartTarget, startTargetOf, isRestartableState } = await import('../cold-start-target.js');

const baseState: DaemonState = {
  pid: 123,
  port: 4001,
  url: 'http://localhost:4001',
  profile: 'state-profile',
  gatewayKey: 'k',
  startedAt: '2026-11-30T00:00:00.000Z',
};
const restartable: DaemonState = { ...baseState, targetUrl: 'https://t.example.com', provider: 'ai-run-sso' };

describe('coldStartTarget', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readConnectionRecord.mockResolvedValue({ version: 1, profile: 'record-profile', updatedAt: 'x' });
    mocks.getActiveProfileName.mockResolvedValue('cwd-profile');
  });

  it('a live non-local state is the target', async () => {
    mocks.readState.mockResolvedValue(baseState);
    mocks.isDaemonAlive.mockResolvedValue(true);
    expect(await coldStartTarget()).toEqual({ kind: 'state', profile: 'state-profile', state: baseState });
  });

  it('a dead restartable state is the target', async () => {
    mocks.readState.mockResolvedValue(restartable);
    mocks.isDaemonAlive.mockResolvedValue(false);
    expect(await coldStartTarget()).toEqual({ kind: 'state', profile: 'state-profile', state: restartable });
  });

  it('a dead state that names no upstream falls to the connection record', async () => {
    mocks.readState.mockResolvedValue(baseState);
    mocks.isDaemonAlive.mockResolvedValue(false);
    expect(await coldStartTarget()).toEqual({ kind: 'record', profile: 'record-profile' });
  });

  it('with no state and no record, the cwd active profile is the target', async () => {
    mocks.readState.mockResolvedValue(null);
    mocks.readConnectionRecord.mockResolvedValue(null);
    expect(await coldStartTarget('/some/dir')).toEqual({ kind: 'cwd', profile: 'cwd-profile' });
    expect(mocks.getActiveProfileName).toHaveBeenCalledWith('/some/dir');
  });

  it('a live local-mode daemon has no target profile', async () => {
    mocks.readState.mockResolvedValue({ ...baseState, mode: 'local' });
    mocks.isDaemonAlive.mockResolvedValue(true);
    expect(await coldStartTarget()).toBeUndefined();
  });

  it('a stopped local-mode daemon has no target profile either', async () => {
    mocks.readState.mockResolvedValue({ ...baseState, profile: '', mode: 'local' });
    mocks.isDaemonAlive.mockResolvedValue(false);
    expect(await coldStartTarget()).toBeUndefined();
    expect(mocks.readConnectionRecord).not.toHaveBeenCalled();
  });

  it('isRestartableState is true only for a state naming target and provider', () => {
    expect(isRestartableState(restartable)).toBe(true);
    expect(isRestartableState(baseState)).toBe(false);
  });
});

describe('startTargetOf(state, cwd): the profile a start brings the daemon up on', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.readConnectionRecord.mockResolvedValue({ version: 1, profile: 'record-profile', updatedAt: 'x' });
    mocks.getActiveProfileName.mockResolvedValue('cwd-profile');
  });

  it('a restartable state is the target, alive or not', async () => {
    mocks.isDaemonAlive.mockResolvedValue(true);
    expect(await startTargetOf(restartable, '/d')).toEqual({ kind: 'state', profile: 'state-profile', state: restartable });
  });

  it('a live state that names no upstream falls to the connection record', async () => {
    mocks.isDaemonAlive.mockResolvedValue(true);
    expect(await startTargetOf(baseState, '/d')).toEqual({ kind: 'record', profile: 'record-profile' });
  });

  it('a local-mode state, live or stopped, falls to the connection record, then the cwd profile', async () => {
    const local: DaemonState = { ...baseState, profile: '', mode: 'local' };
    mocks.isDaemonAlive.mockResolvedValue(true);
    expect(await startTargetOf(local, '/d')).toEqual({ kind: 'record', profile: 'record-profile' });
    mocks.readConnectionRecord.mockResolvedValue(null);
    mocks.isDaemonAlive.mockResolvedValue(false);
    expect(await startTargetOf(local, '/d')).toEqual({ kind: 'cwd', profile: 'cwd-profile' });
    expect(mocks.getActiveProfileName).toHaveBeenCalledWith('/d');
  });

  it('with no state, the record is the target', async () => {
    expect(await startTargetOf(null, '/d')).toEqual({ kind: 'record', profile: 'record-profile' });
  });
});
