/**
 * `codemie proxy connect --claude-desktop`: finds the user's gateway profiles in Claude Desktop's library, imports the
 * categories the user chose into one reused "CodeMie Proxy" profile, applies it and reports. The seven steps, in order:
 * read strictly, classify, pick the source, fetch and list, choose, warn then apply under the lock, report. The user's
 * own profile files are never written; nothing CodeMie-specific goes into Desktop's files (the record is separate).
 */

import {
  appliedConfigId,
  classify,
  readLibrary,
  writeProfile,
  type Library,
  type LibraryProfile,
  type NormalizedProfile,
  type ProfileKind,
} from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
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
  mapCanonicalToDesktop,
  mergeManagedMcpServers,
  readManagedMcpState,
  reconcileManagedMcpServers,
  selectDefaultsForFailedFetch,
  writeManagedMcpState,
  type ManagedMcpServerEntry,
} from './desktop.js';
import { compose, displayName, listSource, type Category, type ComposeResult } from './desktop-import.js';
import {
  CODEMIE_PROFILE_NAME,
  applyCodemieProfile,
  readDesktopState,
  withDesktopLock,
  type DesktopState,
} from './desktop-library.js';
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
}

export interface DesktopConnectSeams {
  prompts: {
    pickSource(names: string[]): Promise<string | null>;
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
  /** What was found in the source profile, the projects statement and the option that imports it (steps 4-5). */
  listing: string[];
  /** The final report (step 7): applied profile, imports, skips, collisions, added hosts, notes, restart notice. */
  report: string[];
  /** Everything that warns: legacy profiles, a recorded profile no longer CodeMie's, marketplaces that will be lost. */
  warnings: string[];
}

const CATEGORY_ORDER: Category[] = ['mcp', 'plugins', 'settings'];
const PLUGIN_SWITCHES_ITEM = 'plugin switches';
const DEFAULT_PROFILE_LABEL = '(unnamed profile)';

const PROJECTS_STATEMENT =
  'Projects from an earlier gateway profile stay available in gateway mode. ' +
  'Projects from the Claude login do not appear in gateway mode.';
const ACCOUNT_PLUGINS_NOTE =
  'Note: claude.ai account plugins do not carry over into gateway mode. ' +
  "To use them here, add their marketplaces in Desktop's plugin settings.";
const RESTART_NOTICE = 'Restart Claude Desktop to apply changes.';

interface Candidate {
  id: string;
  name: string;
  profile: LibraryProfile;
}

function labelOf(name: string, id: string): string {
  return displayName(name === '' ? id : name) || DEFAULT_PROFILE_LABEL;
}

function names(candidates: Candidate[]): string {
  return candidates.map((candidate) => `"${labelOf(candidate.name, candidate.id)}"`).join(', ');
}

/** The categories of the source that hold something to import, with the names to show for each. */
function categoryItems(shape: NormalizedProfile): Map<Category, string[]> {
  const listing = listSource(shape);
  const switches = shape.switches.userMarketplaces !== undefined || shape.switches.userPlugins !== undefined;
  const plugins = [...listing.plugins, ...(switches ? [PLUGIN_SWITCHES_ITEM] : []), ...listing.unrecognisedPlugin];
  const items = new Map<Category, string[]>();
  if (listing.mcp.length > 0) items.set('mcp', listing.mcp);
  if (plugins.length > 0) items.set('plugins', plugins);
  if (listing.settings.length > 0) items.set('settings', listing.settings);
  return items;
}

function describeFound(label: string, shape: NormalizedProfile, items: Map<Category, string[]>): string {
  const listing = listSource(shape);
  const parts: string[] = [];
  if (listing.mcp.length > 0) parts.push(`MCP servers (${listing.mcp.length}): ${listing.mcp.join(', ')}`);
  const plugins = items.get('plugins') ?? [];
  if (plugins.length > 0) parts.push(`plugins (${plugins.length}): ${plugins.join(', ')}`);
  if (listing.settings.length > 0) parts.push(`other settings (${listing.settings.length}): ${listing.settings.join(', ')}`);
  return parts.length > 0 ? `Found in "${label}": ${parts.join('; ')}.` : `Found in "${label}": nothing to import.`;
}

function chooseCandidate(from: string, library: Library, kinds: Map<string, ProfileKind>, candidates: Candidate[]): Candidate {
  const byId = [...library.profiles].filter(([id]) => id === from);
  const matches = byId.length > 0 ? byId : [...library.profiles].filter(([, profile]) => profile.name === from);
  if (matches.length === 0) {
    throw new ConfigurationError(
      `No Claude Desktop profile named or numbered "${displayName(from)}" in ${library.libDir}. ` +
      `Profiles to import from: ${names(candidates) || 'none'}. No file was changed.`
    );
  }
  if (matches.length > 1) {
    throw new ConfigurationError(
      `More than one Claude Desktop profile is named "${displayName(from)}"; give --from the profile id instead. No file was changed.`
    );
  }
  const [id, profile] = matches[0];
  const kind = kinds.get(id);
  if (kind === 'user') return { id, name: profile.name, profile };
  const why = kind === 'codemie'
    ? "it is CodeMie's own profile"
    : kind === 'legacy'
      ? "it holds CodeMie's gateway from an earlier connect; re-enter your earlier gateway values in Desktop"
      : 'it is not a gateway profile';
  throw new ConfigurationError(
    `Cannot import from "${displayName(from)}": ${why}. Profiles to import from: ${names(candidates) || 'none'}. No file was changed.`
  );
}

/** Steps 2-3: the source profile, or null when there is none to import from (null result with `cancelled` set when asked and cancelled). */
async function pickSource(
  options: DesktopConnectOptions,
  seams: DesktopConnectSeams,
  library: Library,
  kinds: Map<string, ProfileKind>
): Promise<{ source: Candidate | null; cancelled: boolean }> {
  const candidates: Candidate[] = [...library.profiles]
    .filter(([id]) => kinds.get(id) === 'user')
    .map(([id, profile]) => ({ id, name: profile.name, profile }));

  if (options.from !== undefined) return { source: chooseCandidate(options.from, library, kinds, candidates), cancelled: false };
  if (candidates.length <= 1) return { source: candidates[0] ?? null, cancelled: false };

  const appliedId = appliedConfigId(library.meta);
  const applied = candidates.find((candidate) => candidate.id === appliedId);
  if (applied) return { source: applied, cancelled: false };

  if (!options.interactive) {
    throw new ConfigurationError(
      `Claude Desktop has several gateway profiles and none is applied: ${names(candidates)}. ` +
      'Choose one with --from <profile name or id>. No file was changed.'
    );
  }
  const plain = candidates.map((candidate) => labelOf(candidate.name, candidate.id));
  const labels = plain.map((label, index) => (plain.indexOf(label) === index && plain.lastIndexOf(label) === index
    ? label
    : `${label} [${displayName(candidates[index].id)}]`));
  const chosen = await seams.prompts.pickSource(labels);
  const index = chosen === null ? -1 : labels.indexOf(chosen);
  return index < 0 ? { source: null, cancelled: true } : { source: candidates[index], cancelled: false };
}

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

function firstOfKind(kinds: Map<string, ProfileKind>, kind: ProfileKind): string | undefined {
  for (const [id, current] of kinds) {
    if (current === kind) return id;
  }
  return undefined;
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

function importedLines(label: string, composed: ComposeResult): string[] {
  const { mcp, marketplaces, settings } = composed.imported;
  const parts: string[] = [];
  if (mcp.length > 0) parts.push(`MCP servers (${mcp.length}): ${mcp.join(', ')}`);
  if (marketplaces.length > 0) parts.push(`plugin marketplaces (${marketplaces.length}): ${marketplaces.join(', ')}`);
  if (settings.length > 0) parts.push(`other settings (${settings.length}): ${settings.join(', ')}`);
  return [parts.length > 0 ? `Imported from "${label}": ${parts.join('; ')}.` : `Imported nothing from "${label}".`];
}

function reportLines(
  profileId: string,
  source: { label: string } | null,
  composed: ComposeResult,
  collisions: ComposeResult['collisions']
): string[] {
  const lines = [`Applied Claude Desktop profile "${CODEMIE_PROFILE_NAME}" (${displayName(profileId)}).`];
  if (source !== null) lines.push(...importedLines(source.label, composed));
  for (const { item, reason } of composed.skipped) lines.push(`Not imported: ${item} — ${reason}.`);
  for (const { name, with: owner } of collisions) {
    lines.push(
      `Name collision: "${name}" is also ${owner === 'org' ? 'published by your organisation' : 'a CodeMie default'}; ` +
      'that entry is kept and yours was not added.'
    );
  }
  if (composed.addedHosts.length > 0) {
    lines.push(`Added to the allowed hosts: ${composed.addedHosts.join(', ')} (the gateway needs ${composed.addedHosts.length === 1 ? 'it' : 'them'}).`);
  }
  if (source === null) lines.push(ACCOUNT_PLUGINS_NOTE);
  lines.push(RESTART_NOTICE);
  return lines;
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

  // 1. Read, strictly: anything unreadable aborts here, before any write.
  const library = await readLibrary(baseDir, state.gatewayKey);
  const stored = await readDesktopState();
  const record: DesktopState | null = stored !== null && stored.baseDir === baseDir ? stored : null;

  // 2. Classify
  const kinds = new Map<string, ProfileKind>();
  for (const [id, profile] of library.profiles) {
    kinds.set(id, classify(profile.shape, id, profile.name, record, state.gatewayKey));
  }
  for (const [id, profile] of library.profiles) {
    if (kinds.get(id) === 'legacy') {
      warn(
        `Claude Desktop profile "${labelOf(profile.name, id)}" holds CodeMie's gateway from an earlier connect. It was left unchanged ` +
        'and is not offered as an import source; re-enter your earlier gateway values in Desktop if you want them back.'
      );
    }
  }
  const recordedId = record?.codemieProfileId ?? null;
  if (recordedId !== null && library.profiles.has(recordedId) && kinds.get(recordedId) !== 'codemie') {
    const profile = library.profiles.get(recordedId) as LibraryProfile;
    warn(
      `Claude Desktop profile "${labelOf(profile.name, recordedId)}" is no longer CodeMie's gateway (it was edited); it was left unchanged ` +
      'and a new CodeMie profile is used.'
    );
  }
  logger.debug('[claude-desktop] Classified Desktop profiles', ...sanitizeLogArgs({ profileCount: library.profiles.size }));

  // 3. Pick the source
  const picked = await pickSource(options, seams, library, kinds);
  if (picked.cancelled) return { ...result, status: 'cancelled' };
  const source = picked.source;

  // 4. Fetch (a failure changes nothing), then list
  await checkModels(state, seams);
  const org = await fetchOrg(state, seams);

  const codemieId = firstOfKind(kinds, 'codemie');
  const existing = codemieId === undefined ? undefined : library.profiles.get(codemieId);
  const existingShape = existing?.shape;

  const items = source === null ? new Map<Category, string[]>() : categoryItems(source.profile.shape);
  const sourceLabel = source === null ? '' : labelOf(source.name, source.id);
  if (source !== null) say(describeFound(sourceLabel, source.profile.shape, items));
  say(PROJECTS_STATEMENT);

  // 5. Choose
  const choice = source === null
    ? { accepted: new Set<Category>(), cancelled: false, asked: false }
    : await chooseCategories(options, seams, items);
  if (choice.cancelled) return { ...result, status: 'cancelled' };
  if (source !== null && !choice.asked && options.import === undefined && items.size > 0) {
    const categories = CATEGORY_ORDER.filter((category) => items.has(category)).join(',');
    say(`Nothing was imported from "${sourceLabel}". To import it, run: codemie proxy connect --claude-desktop --import ${categories}`);
  }

  // The managed set: bundled defaults narrowed on a failed fetch, merged with the org catalog.
  const orgFetchSucceeded = org !== null;
  const seedDefaults = orgFetchSucceeded
    ? DEFAULT_MANAGED_MCP_SERVERS
    : selectDefaultsForFailedFetch(existingShape?.mcpServers ?? []);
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
    choice.accepted,
    { org: (org ?? []).map(asRecord), bundled: bundled.map(asRecord) },
    existingShape
  );

  // 6. Warn, then apply
  if (composed.markerLossWarning.length > 0) {
    warn(
      `Not importing plugin marketplaces: ${composed.markerLossWarning.join(', ')}. ` +
      'Desktop will remove the plugins installed from them when it restarts.'
    );
  }

  const previouslyManaged = orgFetchSucceeded ? await readManagedMcpState(getManagedMcpStatePath()) : [];
  const reconciled = reconcileManagedMcpServers(composed.shape.mcpServers ?? [], managed, previouslyManaged);
  const collisions = composed.collisions;

  const gatewayKey = `${state.gatewayKey}.${CLAUDE_DESKTOP}`;
  const layout = composed.shape.layout ?? 'flat';
  const profile = writeProfile(
    {
      ...composed.shape,
      provider: 'gateway',
      gatewayUrl: state.url,
      gatewayKey,
      modelDiscovery: true,
      mcpServers: reconciled.servers.filter((server): server is Record<string, unknown> => typeof server === 'object' && server !== null),
    },
    layout,
    existing?.raw
  );

  const importedNow = composed.imported.mcp.length + composed.imported.marketplaces.length + composed.imported.settings.length > 0;
  const nextState: Omit<DesktopState, 'applied' | 'previousAppliedId'> = {
    version: 1,
    baseDir,
    codemieProfileId: null,
    sourceProfile: importedNow && source !== null
      ? { kind: 'profile', id: source.id, name: source.name }
      : (existing ? record?.sourceProfile ?? null : null),
    imported: importedNow
      ? {
          mcp: unique([...(record?.imported.mcp ?? []), ...composed.imported.mcp]),
          marketplaces: unique([...(record?.imported.marketplaces ?? []), ...composed.imported.marketplaces]),
          settings: unique([...(record?.imported.settings ?? []), ...composed.imported.settings]),
        }
      : (existing ? record?.imported ?? { mcp: [], marketplaces: [], settings: [] } : { mcp: [], marketplaces: [], settings: [] }),
    legacyProfiles: record?.legacyProfiles ?? [],
  };

  const applied = await withDesktopLock(async () => {
    // Write-ahead: the union of earlier and new managed names is recorded before the profile, so a crash between the
    // two never orphans an entry; it is narrowed to the exact set once the profile is durable.
    if (orgFetchSucceeded) {
      await writeManagedMcpState(getManagedMcpStatePath(), unique([...previouslyManaged, ...reconciled.managedNames]));
    }
    const done = await applyCodemieProfile({
      baseDir,
      profileId: null,
      profile,
      sourceHash: source === null ? null : { id: source.id, hash: source.profile.hash },
      state: nextState,
      localKey: state.gatewayKey,
    });
    if (orgFetchSucceeded) await writeManagedMcpState(getManagedMcpStatePath(), reconciled.managedNames);
    return done;
  });

  // 7. Report
  result.profileId = applied.profileId;
  result.report = reportLines(applied.profileId, source === null ? null : { label: sourceLabel }, composed, collisions);
  logger.info(
    '[proxy] Claude Desktop CodeMie profile applied',
    ...sanitizeLogArgs({ profileId: applied.profileId, imported: composed.imported, collisionCount: collisions.length })
  );
  return result;
}
