/**
 * `codemie proxy connect --claude-desktop`: finds the user's gateway profiles in Claude Desktop's library, imports the
 * categories the user chose into one reused "CodeMie Proxy" profile, applies it and reports. The seven steps, in order:
 * read strictly, classify, pick the source, fetch and list, choose, warn then apply under the lock, report. The user's
 * own profile files are never written; nothing CodeMie-specific goes into Desktop's files (the record is separate).
 */

import { join } from 'node:path';
import {
  writeProfile,
  type NormalizedProfile,
  type ProfileKind,
} from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { readLibrary, type Library, type LibraryProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.library.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { CLAUDE_DESKTOP } from '@/providers/plugins/sso/proxy/proxy-clients.js';
import type { DaemonState } from '../daemon-manager.js';
import {
  DEFAULT_MANAGED_MCP_SERVERS,
  fetchClaudeModels,
  getDesktopBaseDir,
  getManagedMcpStatePath,
  isCodeMieDesktopConfig,
  mapCanonicalToDesktop,
  mergeManagedMcpServers,
  NO_MANAGED_MCP_HISTORY,
  readManagedMcpState,
  reconcileManagedMcpServers,
  type ManagedMcpHistory,
  selectDefaultsForFailedFetch,
  writeManagedMcpRecord,
  type ManagedMcpServerEntry,
} from './desktop.js';
import { compose, displayName, IMPORT_NOTHING, lostPlugins, summarizeOauthShapes, type Category, type ComposeResult } from './desktop-import.js';
import {
  PROJECTS_STATEMENT,
  categoryItems,
  describeFound,
  labelOf,
  pluginLossLine,
  reportLines,
} from './desktop-report.js';
import {
  applyCodemieProfile,
  classifyAll,
  readDesktopState,
  resolveCodemieId,
  withDesktopLock,
  type DesktopState,
} from './desktop-library.js';
import { appliedProfileShape, pickSource, type Candidate } from './desktop-source.js';
import { buildProxyLlmModelsUrl } from './tenant-catalog.js';
import type { fetchManagedMcpServers } from './managed-mcp-remote.js';

export interface DesktopConnectOptions {
  /** `--from`: a profile name or id, compared as typed against the raw values. */
  from?: string;
  /** `--import`: the categories to take without asking. */
  import?: Category[] | 'all' | 'none';
  /** Whether a terminal can be asked (`canPromptForProject()`). */
  interactive: boolean;
  state: DaemonState;
  verbose?: boolean;
  /** The CodeMie entry the orchestrator resolved before its provider-settings gate; the write must land on it. */
  targetConfigPath?: string;
}

export interface DesktopConnectSeams {
  prompts: {
    pickSource(names: string[]): Promise<string | typeof IMPORT_NOTHING | null>;
    /** null = cancelled. */
    confirmCategory(category: Category, names: string[]): Promise<boolean | null>;
  };
  fetchCatalog: typeof fetchManagedMcpServers;
  fetchModels: typeof fetchClaudeModels;
  baseDir?: string;
  /** Called live, in order, with what must reach the user before anything is written (listing, warnings). */
  print?: (line: string, level?: 'info' | 'warn') => void;
}

export interface DesktopConnectResult {
  status: 'applied' | 'cancelled';
  profileId?: string;
  /** The profile file written. */
  configPath?: string;
  /** The name of the profile that was applied before connect switched Desktop to CodeMie's, when it did. */
  switchedFrom?: string;
  /** What was found in the source profile, the projects statement and the option that imports it (steps 4-5). */
  listing: string[];
  /** The final report (step 7): applied profile, imports, skips, collisions, added hosts, notes, restart notice. */
  report: string[];
  /** Everything that warns: legacy profiles, a recorded profile no longer CodeMie's, marketplaces that will be lost. */
  warnings: string[];
}

const CATEGORY_ORDER: Category[] = ['mcp', 'plugins', 'settings'];

/** Step 5: the categories to import. `cancelled` when a prompt was closed. */
async function chooseCategories(
  options: DesktopConnectOptions,
  seams: DesktopConnectSeams,
  items: Map<Category, string[]>
): Promise<{ accepted: Set<Category>; cancelled: boolean; asked: boolean }> {
  if (options.import === 'all') return { accepted: new Set(CATEGORY_ORDER), cancelled: false, asked: false };
  if (options.import === 'none') return { accepted: new Set(), cancelled: false, asked: false };
  if (Array.isArray(options.import)) return { accepted: new Set(options.import), cancelled: false, asked: false };
  if (!options.interactive) return { accepted: new Set(), cancelled: false, asked: false };

  const accepted = new Set<Category>();
  for (const category of CATEGORY_ORDER) {
    const shown = items.get(category);
    if (shown === undefined) continue;
    const answer = await seams.prompts.confirmCategory(category, shown);
    if (answer === null) return { accepted, cancelled: true, asked: true };
    if (answer) accepted.add(category);
  }
  return { accepted, cancelled: false, asked: true };
}

/** The org catalog as Desktop entries, or null when the fetch failed (which must never revoke anything). */
async function fetchOrg(state: DaemonState, seams: DesktopConnectSeams): Promise<ManagedMcpServerEntry[] | null> {
  const canonical = state.syncCodeMieUrl ? await seams.fetchCatalog('claude-desktop', state.syncCodeMieUrl) : null;
  return canonical ? mapCanonicalToDesktop(canonical) : null;
}

async function checkModels(state: DaemonState, seams: DesktopConnectSeams): Promise<void> {
  const models = await seams.fetchModels(state.url, state.gatewayKey, state.project);
  if (models !== null && models.length === 0) {
    throw new ConfigurationError(
      state.project
        ? `Project "${displayName(state.project)}" does not allow any Claude models. Select at least one Claude model or router ` +
          "on the project's Models tab, then run `codemie proxy connect --claude-desktop` again."
        : `Local proxy did not expose any Claude models from ${buildProxyLlmModelsUrl(state.url, undefined)}.`
    );
  }
}

function asRecord(entry: ManagedMcpServerEntry): Record<string, unknown> {
  return { ...entry };
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

/** Step 2: what each profile in the library is; names the profiles CodeMie will not touch. */
function classifyLibrary(library: Library, record: DesktopState | null, localKey: string, warn: (line: string) => void): Map<string, ProfileKind> {
  const kinds = classifyAll(library, record, localKey);
  for (const [id, profile] of library.profiles) {
    if (kinds.get(id) === 'legacy') {
      warn(
        `Profile "${labelOf(profile.name, id)}" holds CodeMie's gateway from an earlier connect.\n` +
        '  It was left unchanged and is not offered for import. To get your old values back, re-enter them in Desktop.'
      );
    }
  }
  const recordedId = record?.codemieProfileId ?? null;
  if (recordedId !== null && library.profiles.has(recordedId) && kinds.get(recordedId) !== 'codemie') {
    const profile = library.profiles.get(recordedId) as LibraryProfile;
    warn(
      `Profile "${labelOf(profile.name, recordedId)}" is no longer CodeMie's gateway (it was edited).\n` +
      '  It was left unchanged and a new CodeMie profile is used.'
    );
  }
  logger.debug('[claude-desktop] Classified Desktop profiles', ...sanitizeLogArgs({ profileCount: library.profiles.size }));
  return kinds;
}

interface Composition {
  managed: ManagedMcpServerEntry[];
  composed: ComposeResult;
  orgFetchSucceeded: boolean;
  displacedDefaults: string[];
  /** The bundled defaults written this run; their names are matched by exact spelling. */
  bundledNames: string[];
}

/** Steps 5-6 groundwork: the managed set (defaults narrowed on a failed fetch, none when the stored list is unreadable, merged with the org catalog) and the composed profile. */
function composeProfile(
  source: Candidate | null,
  accepted: Set<Category>,
  org: ManagedMcpServerEntry[] | null,
  existingShape: NormalizedProfile | undefined
): Composition {
  const orgFetchSucceeded = org !== null;
  const seedDefaults = orgFetchSucceeded
    ? DEFAULT_MANAGED_MCP_SERVERS
    : existingShape?.mcpUnreadable === true ? [] : selectDefaultsForFailedFetch(existingShape?.mcpServers ?? []);
  const { managed, oauthDowngrades, displacedDefaults } = mergeManagedMcpServers(seedDefaults, org ?? []);
  if (oauthDowngrades.length > 0) {
    logger.warn(
      '[proxy] Managed MCP entry published without the auth its bundled default declares (auth downgrade) — forwarding it as published',
      ...sanitizeLogArgs({ oauthDowngradeCount: oauthDowngrades.length })
    );
  }
  const displaced = new Set(displacedDefaults);
  const bundled = seedDefaults.filter((entry) => !displaced.has(entry.name));
  const composed = compose(
    source?.profile.shape ?? null,
    accepted,
    { org: (org ?? []).map(asRecord), bundled: bundled.map(asRecord) },
    existingShape
  );
  return { managed, composed, orgFetchSucceeded, displacedDefaults, bundledNames: bundled.map((entry) => entry.name) };
}

/**
 * The second reconcile (against what CodeMie managed before) can still supersede an imported server. An import counts as
 * lost only when no server of its exact name is left in the written list: CodeMie's own earlier entry of the same name
 * (letter case aside) is dropped too, and must not be blamed on the user's server. A lost server is named as skipped with
 * the reconcile's reason and removed from `imported`.
 */
function withoutDroppedImports(
  composed: ComposeResult,
  dropped: { name: string; reason: string }[],
  written: unknown[]
): ComposeResult {
  const writtenNames = new Set(written.map((server) => (typeof server === 'object' && server !== null ? (server as { name?: unknown }).name : undefined)));
  const reasons = new Map(dropped.filter(({ name }) => name !== '').map(({ name, reason }) => [displayName(name), reason]));
  const lost = composed.imported.mcp.filter((name) => !writtenNames.has(name));
  if (lost.length === 0) return composed;
  const reasonOf = (name: string): string => reasons.get(name) ?? 'CodeMie manages a server of that name';
  return {
    ...composed,
    imported: { ...composed.imported, mcp: composed.imported.mcp.filter((name) => writtenNames.has(name)) },
    skipped: [...composed.skipped, ...lost.map((name) => ({ item: name, reason: reasonOf(name) }))],
  };
}

function emptyImported(): DesktopState['imported'] {
  return { mcp: [], marketplaces: [], settings: [] };
}

/** The record to keep: this run's imports added to those of earlier runs on the same CodeMie profile. */
function nextRecord(
  baseDir: string,
  source: Candidate | null,
  composed: ComposeResult,
  record: DesktopState | null,
  reused: boolean
): Omit<DesktopState, 'applied' | 'previousAppliedId'> {
  const { mcp, marketplaces, settings } = composed.imported;
  const importedNow = mcp.length + marketplaces.length + settings.length > 0;
  const earlier = reused ? record?.imported ?? emptyImported() : emptyImported();
  const keptSource = reused ? record?.sourceProfile ?? null : null;
  return {
    version: 1,
    baseDir,
    codemieProfileId: null,
    sourceProfile: importedNow && source !== null ? { kind: 'profile', id: source.id, name: source.name } : keptSource,
    imported: importedNow
      ? {
          mcp: unique([...(reused ? earlier.mcp : []), ...mcp]),
          marketplaces: unique([...(reused ? earlier.marketplaces : []), ...marketplaces]),
          settings: unique([...(reused ? earlier.settings : []), ...settings]),
        }
      : earlier,
    legacyProfiles: record?.legacyProfiles ?? [],
  };
}

/** What the reconcile decided and the marker held before it; the marker is journaled around the profile write. */
interface ManagedWrite {
  reconciled: ReturnType<typeof reconcileManagedMcpServers>;
  history: ManagedMcpHistory;
  orgFetchSucceeded: boolean;
}

/**
 * Step 6: the profile under the one Desktop-config lock, with upstream's journal around it: the union of earlier and new
 * managed names and both fingerprint sets are recorded before the profile (so a crash between the two never orphans an
 * entry or makes CodeMie's own write look like a user edit), and the exact set after it is durable. A failed apply puts
 * the record back as it was. The marker is the record of the profile the apply writes, so it is keyed by that id.
 */
async function applyUnderLock(
  options: DesktopConnectOptions,
  baseDir: string,
  source: Candidate | null,
  profile: Record<string, unknown>,
  nextState: Omit<DesktopState, 'applied' | 'previousAppliedId'>,
  managed: ManagedWrite
): Promise<{ profileId: string; switchedFrom?: string }> {
  return withDesktopLock(async () => {
    const marker = getManagedMcpStatePath();
    const { reconciled, history, orgFetchSucceeded } = managed;
    // The id is only known to the apply; it journals through this hook once it has chosen and checked the target.
    return applyCodemieProfile({
      baseDir,
      profileId: null,
      profile,
      sourceHash: source === null ? null : { id: source.id, hash: source.profile.hash },
      state: nextState,
      localKey: options.state.gatewayKey,
      targetConfigPath: options.targetConfigPath,
      beforeWrite: async (profileId) => {
        if (!orgFetchSucceeded) return;
        await writeManagedMcpRecord(marker, profileId, {
          managedNames: unique([...history.managedNames, ...reconciled.managedNames]),
          fingerprints: reconciled.priorFingerprints,
          pendingFingerprints: reconciled.fingerprints,
        });
      },
      afterWrite: async (profileId) => {
        if (!orgFetchSucceeded) return;
        await writeManagedMcpRecord(marker, profileId, { managedNames: reconciled.managedNames, fingerprints: reconciled.fingerprints });
      },
      onFailure: async (profileId) => {
        if (!orgFetchSucceeded) return;
        const before = history.tied ? { managedNames: history.managedNames, fingerprints: history.fingerprints } : null;
        await writeManagedMcpRecord(marker, profileId, before).catch(() => undefined);
      },
    });
  });
}

function logApplied(profileId: string, composed: ComposeResult, mcp: { servers: unknown[]; displacedDefaults: string[] }): void {
  logger.info(
    '[proxy] Claude Desktop CodeMie profile applied',
    ...sanitizeLogArgs({ profileId, imported: composed.imported, collisions: composed.collisions })
  );
  const shapes = summarizeOauthShapes(mcp.servers);
  logger.info(
    '[proxy] Claude Desktop managed MCP list written',
    ...sanitizeLogArgs({
      managedMcpServerCount: mcp.servers.length,
      displacedDefaults: mcp.displacedDefaults,
      oauthConfiguredCount: shapes.oauthConfigured,
      oauthFlaggedCount: shapes.oauthFlagged,
      noAuthCount: shapes.noAuth,
    })
  );
}

interface Chosen {
  accepted: Set<Category>;
  cancelled: boolean;
}

/** Steps 4-5: list what the source holds, then ask (or read the option) which categories to import. */
async function listAndChoose(
  options: DesktopConnectOptions,
  seams: DesktopConnectSeams,
  source: Candidate | null,
  say: (line: string) => void
): Promise<Chosen> {
  const items = source === null ? new Map<Category, string[]>() : categoryItems(source.profile.shape);
  const sourceLabel = source === null ? '' : labelOf(source.name, source.id);
  if (source !== null) say(describeFound(sourceLabel, source.profile.shape, items));
  say(PROJECTS_STATEMENT);
  if (source === null) return { accepted: new Set<Category>(), cancelled: false };

  const choice = await chooseCategories(options, seams, items);
  if (!choice.cancelled && !choice.asked && options.import === undefined && items.size > 0) {
    const categories = CATEGORY_ORDER.filter((category) => items.has(category)).join(',');
    say(`Nothing was imported from "${sourceLabel}".\n  To import it, run: codemie proxy connect --claude-desktop --import ${categories}`);
  }
  return { accepted: choice.accepted, cancelled: choice.cancelled };
}

/** The file content of the CodeMie profile: the composed shape with the connection written as CodeMie's. */
function buildProfile(state: DaemonState, composed: ComposeResult, servers: unknown[], existingRaw: unknown): Record<string, unknown> {
  return writeProfile(
    {
      ...composed.shape,
      provider: 'gateway',
      gatewayUrl: state.url,
      gatewayKey: `${state.gatewayKey}.${CLAUDE_DESKTOP}`,
      modelDiscovery: true,
      mcpServers: servers.filter((server): server is Record<string, unknown> => typeof server === 'object' && server !== null),
    },
    composed.shape.layout ?? 'flat',
    existingRaw
  );
}

/**
 * Connects Claude Desktop to the proxy without touching the user's own profiles: reads the library strictly, offers the
 * user's gateway profile(s) as an import source, composes and applies the one reused CodeMie profile, and reports.
 * Throws `ConfigurationError` (naming the file or the option) before any write on an unreadable library, a source that
 * cannot be chosen, a failed model check or a source that changed meanwhile; a closed prompt returns `cancelled` with
 * nothing written.
 */
export async function connectDesktop(options: DesktopConnectOptions, seams: DesktopConnectSeams): Promise<DesktopConnectResult> {
  const { state } = options;
  const baseDir = seams.baseDir ?? getDesktopBaseDir();
  const result: DesktopConnectResult = { status: 'applied', listing: [], report: [], warnings: [] };
  const say = (line: string): void => {
    result.listing.push(line);
    seams.print?.(line, 'info');
  };
  const warn = (line: string): void => {
    result.warnings.push(line);
    seams.print?.(line, 'warn');
  };

  // 1-2. Read strictly (anything unreadable aborts before any write), classify
  const library = await readLibrary(baseDir, state.gatewayKey);
  const stored = await readDesktopState();
  const record: DesktopState | null = stored !== null && stored.baseDir === baseDir ? stored : null;
  const kinds = classifyLibrary(library, record, state.gatewayKey, warn);

  // 3. Pick the source
  const picked = await pickSource(options, seams, library, kinds, record);
  if (picked.cancelled) return { ...result, status: 'cancelled' };
  const source = picked.source;
  if (picked.unchosen !== undefined) {
    say(
      `Claude Desktop has gateway profiles of yours (${picked.unchosen}) and none is applied, so nothing was imported.\n` +
      '  To import from one, run: codemie proxy connect --claude-desktop --from <profile> --import <mcp,plugins,settings>'
    );
  }

  // 4-5. Fetch (a failure changes nothing), list, choose
  await checkModels(state, seams);
  const org = await fetchOrg(state, seams);
  const codemieId = await resolveCodemieId({ profileId: null, targetConfigPath: options.targetConfigPath }, library, kinds, record, state.gatewayKey);
  const existing = library.profiles.get(codemieId);
  const choice = await listAndChoose(options, seams, source, say);
  if (choice.cancelled) return { ...result, status: 'cancelled' };

  // 6. Warn, then apply
  const { managed, composed: first, orgFetchSucceeded, displacedDefaults, bundledNames } = composeProfile(source, choice.accepted, org, existing?.shape);
  const written = first.shape.marketplaces ?? [];
  const lost = unique([...lostPlugins(appliedProfileShape(library, kinds), written), ...lostPlugins(source?.profile.shape ?? null, written)]);
  if (lost.length > 0) warn(pluginLossLine(lost));
  const marker = getManagedMcpStatePath();
  // The history is the marker's record of this CodeMie profile; an untied record applies only to a profile CodeMie wrote.
  const owned = record?.codemieProfileId === codemieId || isCodeMieDesktopConfig(library.meta, codemieId, existing?.raw, state.gatewayKey);
  const history = orgFetchSucceeded && existing !== undefined ? await readManagedMcpState(marker, codemieId, owned) : NO_MANAGED_MCP_HISTORY;
  const reconciled = reconcileManagedMcpServers(
    first.shape.mcpServers ?? [],
    managed,
    history.managedNames,
    history.fingerprints,
    history.pendingFingerprints,
    bundledNames
  );
  const composed = withoutDroppedImports(first, reconciled.dropped, reconciled.servers);
  const profile = buildProfile(state, composed, reconciled.servers, existing?.raw);
  const nextState = nextRecord(baseDir, source, composed, record, existing !== undefined && record?.codemieProfileId === codemieId);
  const applied = await applyUnderLock(options, baseDir, source, profile, nextState, { reconciled, history, orgFetchSucceeded });

  // 7. Report
  result.profileId = applied.profileId;
  result.configPath = join(library.libDir, `${applied.profileId}.json`);
  if (applied.switchedFrom !== undefined) result.switchedFrom = applied.switchedFrom;
  result.report = reportLines(applied.profileId, source === null ? null : { label: labelOf(source.name, source.id) }, composed, composed.collisions);
  logApplied(applied.profileId, composed, { servers: reconciled.servers, displacedDefaults });
  return result;
}
