/**
 * Claude Desktop gateway import: what a user's gateway profile holds, by category, and what the CodeMie profile
 * takes from it. Pure: reads shapes, returns shapes, touches no file. The user-vs-managed MCP name rule is not
 * written here; it lives in `reconcileManagedMcpServers` and this module asks it.
 */

import type { NormalizedProfile, ProfileLayout } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { reconcileManagedMcpServers, type ManagedMcpServerEntry } from './desktop.js';

export type Category = 'mcp' | 'plugins' | 'settings';

/** The source prompt's answer for "import from none of them": the same as `--import none`. */
export const IMPORT_NOTHING = Symbol('import-nothing');

export interface SourceListing {
  mcp: string[];
  plugins: string[];
  unrecognisedPlugin: string[];
  settings: string[];
}

export interface ComposeResult {
  shape: Partial<NormalizedProfile>;
  imported: { mcp: string[]; marketplaces: string[]; settings: string[] };
  skipped: { item: string; reason: string }[];
  collisions: { name: string; with: 'org' | 'bundled' }[];
  addedHosts: string[];
}

const MAX_DISPLAY_LENGTH = 80;
const NO_NAME = '(no name)';
const SEALED_VALUE_PREFIX = '__sealed__:';
const SEALED_VALUE_REASON = 'sealed value Desktop encrypted for the source profile; it cannot be copied';
const NO_HOST_LIMIT = '*';

// C0/C1 control characters and the bidirectional overrides that can reorder or hide what a terminal shows.
// eslint-disable-next-line no-control-regex
const UNSAFE_DISPLAY_CHARS = /[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The one way a profile-derived name is shown or put in a prompt: control characters removed, length capped. */
export function displayName(raw: string): string {
  const clean = raw.replace(UNSAFE_DISPLAY_CHARS, '');
  const chars = Array.from(clean);
  return chars.length > MAX_DISPLAY_LENGTH ? `${chars.slice(0, MAX_DISPLAY_LENGTH - 1).join('')}…` : clean;
}

/** A file path for display: control characters removed like {@link displayName}, but never cut, so the whole file name stays readable. */
export function displayPath(raw: string): string {
  return raw.replace(UNSAFE_DISPLAY_CHARS, '');
}

/** `a, b, c and N more`: the first names and then a count, so a long list stays on one short line. */
export function summarizeNames(names: string[], max = 3): string {
  // "and 1 more" would hide one name to save no space, so a list one over the cap is shown whole.
  const shown = names.slice(0, names.length === max + 1 ? names.length : max).map(displayName);
  const rest = names.length - shown.length;
  return rest > 0 ? `${shown.join(', ')} and ${rest} more` : shown.join(', ');
}

export interface OauthShapeSummary {
  /** Entries forwarding a structured OAuth client configuration. */
  oauthConfigured: number;
  /** Entries carrying only the legacy `oauth: true` flag. */
  oauthFlagged: number;
  /** Entries with `oauth: false`, no auth information, or that are not a server object. */
  noAuth: number;
}

/** Counts the auth shapes of the written MCP list, so a silent downgrade (every entry landing on no auth) shows in the daemon log. */
export function summarizeOauthShapes(servers: readonly unknown[]): OauthShapeSummary {
  const summary: OauthShapeSummary = { oauthConfigured: 0, oauthFlagged: 0, noAuth: 0 };
  for (const server of servers) {
    const oauth = isRecord(server) ? server.oauth : undefined;
    if (isRecord(oauth)) summary.oauthConfigured += 1;
    else if (oauth === true) summary.oauthFlagged += 1;
    else summary.noAuth += 1;
  }
  return summary;
}

/** The hosts the CodeMie gateway needs in a limited host list. A placeholder until checked against Desktop's Egress page. */
export function requiredEgressHosts(): string[] {
  return ['127.0.0.1'];
}

function serverName(server: Record<string, unknown>): string {
  return typeof server.name === 'string' && server.name !== '' ? displayName(server.name) || NO_NAME : NO_NAME;
}

/** A nameless MCP server is shown by its place in the source list, never by its content, which can hold secrets. */
function namelessLabel(index: number): string {
  return index >= 0 ? `${NO_NAME} #${index + 1}` : NO_NAME;
}

/** A marketplace entry as a short name: a string as it is, an object by its repo, url, path, name or source. */
function marketplaceName(entry: unknown): string {
  if (typeof entry === 'string') return displayName(entry);
  if (isRecord(entry)) {
    for (const key of ['repo', 'url', 'path', 'name', 'source']) {
      const value = entry[key];
      if (typeof value === 'string' && value !== '') return displayName(value);
    }
  }
  return displayName(JSON.stringify(entry) ?? String(entry));
}

function containsSealedValue(value: unknown): boolean {
  if (typeof value === 'string') return value.trimStart().startsWith(SEALED_VALUE_PREFIX);
  if (Array.isArray(value)) return value.some(containsSealedValue);
  if (isRecord(value)) return Object.values(value).some(containsSealedValue);
  return false;
}

/** The source's content by category, every name through {@link displayName}. */
export function listSource(shape: NormalizedProfile): SourceListing {
  return {
    mcp: shape.mcpServers.map(serverName),
    plugins: shape.marketplaces.map(marketplaceName),
    unrecognisedPlugin: shape.unrecognisedPlugin.map(displayName),
    settings: shape.other.map(({ path }) => displayName(path)),
  };
}

function hasName(server: Record<string, unknown>): boolean {
  return typeof server.name === 'string' && server.name !== '';
}

function toManagedEntries(records: Record<string, unknown>[]): ManagedMcpServerEntry[] {
  return records
    .filter((record) => typeof record.name === 'string' && record.name !== '')
    .map((record) => ({ ...record, name: record.name as string, url: typeof record.url === 'string' ? record.url : '' }));
}

interface McpOutcome {
  servers: Record<string, unknown>[];
  imported: string[];
  collisions: ComposeResult['collisions'];
  skipped: ComposeResult['skipped'];
}

/** The source's servers the managed set does not supersede; the name rule is `reconcileManagedMcpServers`'s. */
function importMcp(source: NormalizedProfile, managed: { org: Record<string, unknown>[]; bundled: Record<string, unknown>[] }): McpOutcome {
  const orgEntries = toManagedEntries(managed.org);
  const bundledEntries = toManagedEntries(managed.bundled);
  const managedEntries = [...orgEntries, ...bundledEntries];
  const orgLower = new Set(orgEntries.map((entry) => entry.name.toLowerCase()));

  const { servers, dropped } = reconcileManagedMcpServers(
    source.mcpServers,
    managedEntries,
    [],
    {},
    {},
    bundledEntries.map((entry) => entry.name)
  );
  const reconciled = servers.slice(managedEntries.length).filter(isRecord);
  const keptJson = new Set(reconciled.map((server) => JSON.stringify(server)));
  const kept = reconciled.filter((server) => !containsSealedValue(server));

  const collisions: ComposeResult['collisions'] = [];
  const skipped: ComposeResult['skipped'] = [];
  let namelessReason: string | undefined;
  for (const { name, reason } of dropped) {
    if (name === '') namelessReason = reason;
    else collisions.push({ name: displayName(name), with: orgLower.has(name.toLowerCase()) ? 'org' : 'bundled' });
  }
  if (namelessReason !== undefined) {
    source.mcpServers.forEach((record, index) => {
      if (!hasName(record) && !keptJson.has(JSON.stringify(record))) {
        skipped.push({ item: namelessLabel(index), reason: namelessReason as string });
      }
    });
  }
  for (const server of reconciled.filter(containsSealedValue)) {
    const position = source.mcpServers.findIndex((record) => JSON.stringify(record) === JSON.stringify(server));
    skipped.push({ item: hasName(server) ? serverName(server) : namelessLabel(position), reason: SEALED_VALUE_REASON });
  }
  for (let entry = 1; entry <= (source.mcpDroppedCount ?? 0); entry += 1) {
    skipped.push({ item: `(non-object entry ${entry})`, reason: 'MCP entry that is not a server object; not copied' });
  }
  if (source.mcpUnreadable === true) {
    skipped.push({ item: 'MCP servers', reason: 'the source MCP list could not be read' });
  }
  return { servers: kept, imported: kept.map(serverName), collisions, skipped };
}

/** `incoming` over `existing`: an entry with the same key replaces the existing one in place, the rest are appended. */
function mergeByKey<T>(existing: T[], incoming: T[], keyOf: (item: T) => string): T[] {
  const merged = [...existing];
  for (const item of incoming) {
    const index = merged.findIndex((current) => keyOf(current) === keyOf(item));
    if (index >= 0) merged[index] = item;
    else merged.push(item);
  }
  return merged;
}

interface HostsOutcome {
  hosts: string[];
  added: string[];
  skipped: ComposeResult['skipped'];
}

/** `base` plus the hosts the gateway needs and `base` lacks; a list that already allows everything is left as it is. */
function withRequiredHosts(base: string[], skipped: ComposeResult['skipped'] = []): HostsOutcome {
  if (base.includes(NO_HOST_LIMIT)) return { hosts: [NO_HOST_LIMIT], added: [], skipped };
  const held = new Set(base.map((host) => host.toLowerCase()));
  const added = requiredEgressHosts().filter((host) => !held.has(host.toLowerCase()));
  return { hosts: [...base, ...added], added: added.map(displayName), skipped };
}

/**
 * The CodeMie profile's host list. A source list is kept (plus the required hosts) when something is imported; an absent
 * source list means no limit. A source list that is present but unreadable is never read as no limit: the existing
 * CodeMie list (or, on a first connect, only the required hosts) stands and the list is named as skipped. A reconnect
 * that imports nothing keeps the existing list, so earlier imports keep the hosts they need.
 */
function composeHosts(source: NormalizedProfile | null, accepted: Set<Category>, existing: NormalizedProfile | undefined): HostsOutcome {
  if (source === null) return { hosts: existing?.hosts ?? [NO_HOST_LIMIT], added: [], skipped: [] };
  const unreadable = source.hostsUnreadable === true;
  const skipped = unreadable
    ? [{ item: 'allowed hosts', reason: 'the source host list could not be read; the existing or required hosts are used' }]
    : [];
  if (existing !== undefined && (accepted.size === 0 || unreadable)) return withRequiredHosts(existing.hosts ?? [NO_HOST_LIMIT], skipped);
  if (unreadable) return withRequiredHosts([], skipped);
  if (source.hosts === null || source.hosts.includes(NO_HOST_LIMIT)) return { hosts: [NO_HOST_LIMIT], added: [], skipped };
  return withRequiredHosts(accepted.size > 0 ? source.hosts : []);
}

function composeLayout(source: NormalizedProfile | null, accepted: Set<Category>, existing: NormalizedProfile | undefined): ProfileLayout {
  if (existing) return existing.layout;
  return source?.layout === 'v2' && accepted.size > 0 ? 'v2' : 'flat';
}

/** What the composed profile holds so far, starting from the existing CodeMie profile. */
interface Working {
  mcpServers: Record<string, unknown>[];
  marketplaces: unknown[];
  switches: NormalizedProfile['switches'];
  other: { path: string; value: unknown }[];
}

type ManagedSet = { org: Record<string, unknown>[]; bundled: Record<string, unknown>[] };

function applyMcp(source: NormalizedProfile, managed: ManagedSet, work: Working, result: ComposeResult): void {
  const outcome = importMcp(source, managed);
  work.mcpServers = mergeByKey(work.mcpServers, outcome.servers, (server) => (hasName(server) ? String(server.name) : JSON.stringify(server)));
  result.imported.mcp = outcome.imported;
  result.collisions.push(...outcome.collisions);
  result.skipped.push(...outcome.skipped);
}

function applyPlugins(source: NormalizedProfile, work: Working, result: ComposeResult): void {
  work.marketplaces = mergeByKey(work.marketplaces, source.marketplaces, (entry) => JSON.stringify(entry));
  work.switches = { ...work.switches, ...source.switches };
  result.imported.marketplaces = source.marketplaces.map(marketplaceName);
  for (const path of source.unrecognisedPlugin) {
    result.skipped.push({ item: displayName(path), reason: 'plugin setting this tool does not recognise; not copied' });
  }
}

/**
 * What Desktop may remove at its next sync because the written profile will not hold it: the marketplaces of `subject`
 * whose JSON is not in `written`, then every unrecognised plugin setting name. Nothing for a null subject.
 */
export function lostPlugins(subject: NormalizedProfile | null, written: unknown[]): string[] {
  if (subject === null) return [];
  const held = new Set(written.map((entry) => JSON.stringify(entry)));
  const lost = subject.marketplaces.filter((entry) => !held.has(JSON.stringify(entry))).map(marketplaceName);
  return [...lost, ...subject.unrecognisedPlugin.map(displayName)];
}

/**
 * Other settings keep the path of the layout they were read in, so they can only be written into a profile of that
 * layout; into the other one they are named as skipped, never written as a literal key.
 */
function applySettings(source: NormalizedProfile, layout: ProfileLayout, work: Working, result: ComposeResult): void {
  const carried: { path: string; value: unknown }[] = [];
  for (const setting of source.other) {
    if (containsSealedValue(setting.value)) {
      result.skipped.push({ item: displayName(setting.path), reason: SEALED_VALUE_REASON });
    } else if (source.layout !== layout) {
      result.skipped.push({
        item: displayName(setting.path),
        reason: `setting of a ${source.layout} layout profile; the CodeMie profile uses the ${layout} layout and cannot hold it`,
      });
    } else {
      carried.push(setting);
    }
  }
  work.other = mergeByKey(work.other, carried, (setting) => setting.path);
  result.imported.settings = carried.map(({ path }) => displayName(path));
  for (const path of source.skippedOwned) {
    result.skipped.push({ item: displayName(path), reason: "gateway setting, CodeMie's" });
  }
}

/**
 * What the CodeMie profile holds from the user's source profile, for the categories the user accepted. `source` is
 * null when there is no user gateway profile. `existingCodemie` is the CodeMie profile on a reconnect: an accepted
 * category replaces its same-named entries, a declined one leaves its content alone. The connection (provider, URL,
 * key, credential, model discovery) is never part of the result; connect writes it.
 */
export function compose(
  source: NormalizedProfile | null,
  accepted: Set<Category>,
  managed: ManagedSet,
  existingCodemie?: NormalizedProfile
): ComposeResult {
  const result: ComposeResult = {
    shape: {},
    imported: { mcp: [], marketplaces: [], settings: [] },
    skipped: [],
    collisions: [],
    addedHosts: [],
  };
  const work: Working = {
    mcpServers: [...(existingCodemie?.mcpServers ?? [])],
    marketplaces: [...(existingCodemie?.marketplaces ?? [])],
    switches: { ...(existingCodemie?.switches ?? {}) },
    other: [...(existingCodemie?.other ?? [])],
  };
  const layout = composeLayout(source, accepted, existingCodemie);

  if (source !== null) {
    if (accepted.has('mcp')) applyMcp(source, managed, work, result);
    if (accepted.has('plugins')) applyPlugins(source, work, result);
    if (accepted.has('settings')) applySettings(source, layout, work, result);
  } else {
    work.switches = { userMarketplaces: true, userPlugins: true };
  }

  const { hosts, added, skipped } = composeHosts(source, accepted, existingCodemie);
  result.addedHosts = added;
  result.skipped.push(...skipped);
  result.shape = { layout, hosts, ...work };
  return result;
}
