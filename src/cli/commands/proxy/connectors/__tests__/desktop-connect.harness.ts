/**
 * Shared setup for the `connectDesktop` ports of the old writer's tests: a temp Claude Desktop base dir, `CODEMIE_HOME`
 * stubbed to a temp dir, stubbed seams, and readers for the profile and the managed-MCP marker.
 */
import { beforeEach, afterEach, vi, type Mock } from 'vitest';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { logger } from '@/utils/logger.js';
import type { DaemonState } from '../../daemon-manager.js';
import { connectDesktop, type DesktopConnectOptions, type DesktopConnectResult, type DesktopConnectSeams } from '../desktop-connect.js';

export const GATEWAY_KEY = 'test-gw-key';

/** A profile CodeMie wrote: loopback gateway, the named key. */
export const CODEMIE_MARKED = {
  inferenceProvider: 'gateway',
  inferenceGatewayBaseUrl: 'http://127.0.0.1:4001',
  inferenceGatewayApiKey: `${GATEWAY_KEY}.claude-desktop`,
  managedMcpServers: '[]',
};

export interface MarkerRecord {
  managedNames: string[];
  fingerprints: Record<string, string>;
  pendingFingerprints?: Record<string, string>;
}

export interface ConnectHarness {
  root: string;
  baseDir: string;
  libDir: string;
  metaPath: string;
  markerPath: string;
  fetchModels: Mock;
  fetchCatalog: Mock;
  seed(meta: Record<string, unknown>, profiles: Record<string, unknown>): Promise<void>;
  readJson(path: string): Promise<Record<string, unknown>>;
  seams(): DesktopConnectSeams;
  options(overrides?: Partial<DesktopConnectOptions>): DesktopConnectOptions;
  /** `connectDesktop` with `--import none`, which is what every port runs unless it says otherwise. */
  connect(overrides?: Partial<DesktopConnectOptions>): Promise<DesktopConnectResult>;
  /** The profile named "CodeMie Proxy" in `_meta.json`: its id and file content. */
  codemieProfile(): Promise<{ id: string; profile: Record<string, unknown> }>;
  /** The managed MCP servers written into a profile file content. */
  servers(profile: Record<string, unknown>): Record<string, any>[];
  /** The server list of the CodeMie profile the last run wrote. */
  writtenServers(): Promise<Record<string, any>[]>;
  records(): Promise<Record<string, MarkerRecord>>;
  snapshotLibrary(): Promise<Record<string, string>>;
}

export function daemonState(overrides: Partial<DaemonState> = {}): DaemonState {
  return {
    pid: 1,
    port: 4001,
    url: 'http://127.0.0.1:4001',
    profile: 'p',
    gatewayKey: GATEWAY_KEY,
    syncCodeMieUrl: 'https://codemie.example.com',
    startedAt: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

/** Registers the hooks on the calling suite and returns the harness (its fields are valid inside tests). */
export function useConnectHarness(): ConnectHarness {
  const h = {} as ConnectHarness;

  beforeEach(async () => {
    h.root = await mkdtemp(join(tmpdir(), 'desktop-connect-port-'));
    h.baseDir = join(h.root, 'Claude-3p');
    h.libDir = join(h.baseDir, 'configLibrary');
    h.metaPath = join(h.libDir, '_meta.json');
    h.markerPath = join(h.root, '.codemie', 'proxy', 'desktop-managed-mcp-state.json');
    vi.stubEnv('CODEMIE_HOME', join(h.root, '.codemie'));
    h.fetchModels = vi.fn(async () => [{ id: 'claude-x', isRouter: false }]);
    h.fetchCatalog = vi.fn(async () => []);
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await logger.close();
    await rm(h.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  h.seed = async (meta, profiles) => {
    await mkdir(h.libDir, { recursive: true });
    await writeFile(h.metaPath, JSON.stringify(meta, null, 2), 'utf-8');
    for (const [id, content] of Object.entries(profiles)) {
      await writeFile(join(h.libDir, `${id}.json`), typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf-8');
    }
  };
  h.readJson = async (path) => JSON.parse(await readFile(path, 'utf-8')) as Record<string, unknown>;
  h.seams = () => ({
    prompts: {
      pickSource: (async (names: string[]) => names[0]) as unknown as DesktopConnectSeams['prompts']['pickSource'],
      confirmCategory: (async () => true) as unknown as DesktopConnectSeams['prompts']['confirmCategory'],
    },
    fetchCatalog: h.fetchCatalog as unknown as DesktopConnectSeams['fetchCatalog'],
    fetchModels: h.fetchModels as unknown as DesktopConnectSeams['fetchModels'],
    baseDir: h.baseDir,
  });
  h.options = (overrides = {}) => ({ interactive: false, state: daemonState(), ...overrides });
  h.connect = (overrides = {}) => connectDesktop(h.options({ import: 'none', ...overrides }), h.seams());
  h.codemieProfile = async () => {
    const meta = await h.readJson(h.metaPath);
    const entry = (meta.entries as { id: string; name: string }[]).find((e) => e.name === 'CodeMie Proxy');
    if (!entry) throw new Error('no CodeMie Proxy entry');
    return { id: entry.id, profile: await h.readJson(join(h.libDir, `${entry.id}.json`)) };
  };
  h.servers = (profile) => JSON.parse(profile.managedMcpServers as string) as Record<string, any>[];
  h.writtenServers = async () => h.servers((await h.codemieProfile()).profile);
  h.records = async () => ((await h.readJson(h.markerPath)).configs ?? {}) as Record<string, MarkerRecord>;
  h.snapshotLibrary = async () => {
    const out: Record<string, string> = {};
    if (!existsSync(h.libDir)) return out;
    for (const file of await readdir(h.libDir)) out[file] = await readFile(join(h.libDir, file), 'utf-8');
    return out;
  };
  return h;
}
