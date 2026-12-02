/**
 * The one-time switch of a scheduled run: a machine whose JSON-report install was made before the local mode, with
 * no CodeMie profile and no trace of a proxy against a backend, gets the local mode's install once.
 */
import { existsSync } from 'node:fs';
import { logger } from '@/utils/logger.js';
import { resolveRecordedNode } from '@/utils/processes.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { loadSyncSettings, readSyncSettingsRaw, writeSyncSettings } from '../../analytics/sync/config-store.js';
import { realIdentityDeps } from '../../analytics/sync/identity.js';
import { applyPlanSteps } from '../../analytics/sync/install-plan.js';
import { includeExternalFor } from '../../analytics/sync/policy.js';
import { errorMessage } from '../../analytics/sync/redact.js';
import type { SyncSettings } from '../../analytics/sync/types.js';
import { isMemberFound } from '../../proxy/analytics-clients.js';
import { readConnectionRecord, readState, type DaemonState, type ProxyConnectionRecord } from '../../proxy/daemon-manager.js';
import { standingDownLocalInstallPlanWith, type ClientLookup } from './local-install.js';
import { readBorderFacts, switchMayTry, type BorderFacts } from './border.js';

/** What the one-time switch reads and writes through; a test hands its own. */
export interface LocalSwitchDeps {
  readSettingsRaw(): Promise<string | null>;
  loadSettings(): Promise<SyncSettings | null>;
  /** The global CLI config's `userEmail`. */
  loadUserEmail(): Promise<string | undefined>;
  readConnectionRecord(): Promise<ProxyConnectionRecord | null>;
  readState(): Promise<DaemonState | null>;
  writeSettings(settings: SyncSettings): Promise<void>;
  /** The border facts, given the settings already installed. */
  readBorder(previous: SyncSettings | null): Promise<BorderFacts>;
  applyPlan: typeof applyPlanSteps;
  /** The lookup of a client the plan asks. */
  found: ClientLookup;
  platform: NodeJS.Platform;
}

/** What a switch that ran answers: `warn` when its plan failed or a client found could not be set up, else `ok`. */
export interface LocalSwitchOutcome {
  outcome: 'ok' | 'warn';
  text: string;
}

/**
 * The job's lookup: what `sync install` finds, or the client's own folder — the job's PATH finds no client's binary.
 */
const foundByMemberOrHome: ClientLookup = async (client) => {
  if (await isMemberFound(client.member, { insiders: false })) return true;
  const home = client.home();
  return home !== undefined && existsSync(home);
};

const realDeps: LocalSwitchDeps = {
  readSettingsRaw: () => readSyncSettingsRaw(),
  loadSettings: () => loadSyncSettings(),
  loadUserEmail: () => realIdentityDeps.loadUserEmail(),
  readConnectionRecord: () => readConnectionRecord(),
  readState: () => readState(),
  writeSettings: (settings) => writeSyncSettings(settings),
  readBorder: (previous) => readBorderFacts(previous),
  applyPlan: applyPlanSteps,
  found: foundByMemberOrHome,
  platform: process.platform,
};

/** Answers the value of `promise`, or `failed` when it rejects (logged at debug under `what`). */
async function settle<T>(promise: Promise<T>, what: string): Promise<{ value: T } | 'failed'> {
  try {
    return { value: await promise };
  } catch (error) {
    logger.debug(
      `[local-switch] ${what} failed; the local mode is not tried`,
      ...sanitizeLogArgs({ err: error instanceof Error ? error.message : String(error) })
    );
    return 'failed';
  }
}

/** Whether this machine and its settings may get the one-time attempt; nothing is written here. */
async function mayTry(deps: LocalSwitchDeps): Promise<{ raw: string | null; settings: SyncSettings } | null> {
  const raw = await settle(deps.readSettingsRaw(), 'reading the sync settings');
  if (raw === 'failed') return null;
  const loaded = await settle(deps.loadSettings(), 'loading the sync settings');
  if (loaded === 'failed') return null;
  const settings = loaded.value;
  if (settings === null || settings.local === true || settings.localSwitchTried === true) return null;
  // A stored value outside the three policies answers `undefined`: the local policy would gather nothing.
  if (!includeExternalFor(settings.includeExternal, deps.platform)) return null;

  const border = await settle(deps.readBorder(settings), 'the border check');
  if (border === 'failed' || !switchMayTry(border.value)) return null;
  const email = await settle(deps.loadUserEmail(), 'reading the CLI config email');
  if (email === 'failed' || (email.value !== undefined && email.value !== '')) return null;
  const record = await settle(deps.readConnectionRecord(), 'reading the proxy connection record');
  if (record === 'failed' || record.value !== null) return null;
  const state = await settle(deps.readState(), 'reading the proxy daemon state');
  if (state === 'failed' || state.value?.targetUrl) return null;
  return { raw: raw.value, settings };
}

/** The keys of the stored text when it is a JSON object, else none; never throws. */
export function storedKeys(raw: string | null): Record<string, unknown> {
  if (raw === null) return {};
  try {
    const parsed: unknown = JSON.parse(raw);
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/**
 * The one-time switch to the local mode of a scheduled run, `null` when it did not run. It runs only when the sync
 * settings load with no `local` and no `localSwitchTried`, their policy gathers sessions on this platform, and the
 * machine has no border of `sync install`, no `userEmail` in the global CLI config, no connection record naming a
 * profile and no daemon state with an upstream; a read that fails, or settings changed since they were read, end it
 * with nothing written. Then `localSwitchTried` is written first and the standing-down local plan runs over `found`;
 * what is written, and handed to the plan, keeps every key the file held, the ones the loader does not model too
 * (another program keeps its own keys in this file, and nobody watches the run), with the loaded settings over them;
 * the answer is the line the run logs: the plan's summary, or why the mode was not turned on. Its outcome is `warn`
 * when the plan failed (a step threw, the conclusion failed, an undo failed) or a client found on the machine could
 * not be set up, and `ok` otherwise: the mode turned on with every found client set up, or no client on the machine.
 * Never throws.
 */
export async function switchToLocalOnce(
  deps: LocalSwitchDeps = realDeps
): Promise<LocalSwitchOutcome | null> {
  const allowed = await mayTry(deps);
  if (allowed === null) return null;
  const again = await settle(deps.readSettingsRaw(), 'reading the sync settings again');
  if (again === 'failed' || again.value !== allowed.raw) return null;
  const tried: SyncSettings = { ...storedKeys(allowed.raw), ...allowed.settings, localSwitchTried: true };
  if ((await settle(deps.writeSettings(tried), 'writing the sync settings')) === 'failed') return null;

  const printed: string[] = [];
  let node: Promise<string> | undefined;
  let run: Awaited<ReturnType<typeof applyPlanSteps>>;
  try {
    run = await deps.applyPlan(
      {
        plan: standingDownLocalInstallPlanWith(deps.found),
        print: (line) => printed.push(line),
        resolveRecordedNode: () => (node ??= resolveRecordedNode()),
      },
      tried
    );
  } catch (error) {
    printed.push(errorMessage(error));
    run = null;
  }
  if (run === null) return { outcome: 'warn', text: `local analytics mode not turned on: ${printed.join('; ')}` };
  if (!run.stoodDown) {
    // Told once at the next interactive command; a failure here only loses the notice.
    const writeNotice = async (): Promise<void> => {
      const raw = await deps.readSettingsRaw();
      await deps.writeSettings({ ...tried, ...storedKeys(raw), localSwitchNotice: true } as SyncSettings);
    };
    const noted = await settle(writeNotice(), 'writing the switch notice');
    if (noted === 'failed') logger.debug('[local-switch] the switch notice was not stored');
  }
  const summary = run.summary.map((line) => line.trim()).join('; ');
  return {
    outcome: run.partial ? 'warn' : 'ok',
    text: `local analytics mode ${run.stoodDown ? 'not turned on' : 'turned on'}: ${summary}`,
  };
}
