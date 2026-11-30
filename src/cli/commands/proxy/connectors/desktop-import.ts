/**
 * Claude Desktop gateway import: what a user's gateway profile holds, by category, and what the CodeMie profile
 * takes from it. Pure: reads shapes, returns shapes, touches no file. The user-vs-managed MCP name rule is not
 * written here; it lives in `reconcileManagedMcpServers` and this module asks it.
 */

import type { NormalizedProfile, ProfileLayout } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { reconcileManagedMcpServers, type ManagedMcpServerEntry } from './desktop.js';

export type Category = 'mcp' | 'plugins' | 'settings';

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
  /** Marketplaces and unrecognised plugin settings of the source that the profile will not hold: Desktop may remove their plugins. */
  markerLossWarning: string[];
}

const MAX_DISPLAY_LENGTH = 80;
const NO_NAME = '(no name)';
const SEALED_VALUE_PREFIX = '__sealed__:';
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

/** The hosts the CodeMie gateway needs in a limited host list. A placeholder until checked against Desktop's Egress page. */
export function requiredEgressHosts(): string[] {
  return ['127.0.0.1'];
}

function serverName(server: Record<string, unknown>): string {
  return typeof server.name === 'string' && server.name !== '' ? displayName(server.name) || NO_NAME : NO_NAME;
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

  const { servers, dropped } = reconcileManagedMcpServers(source.mcpServers, managedEntries, []);
  const kept = servers.slice(managedEntries.length).filter(isRecord);

  const collisions: ComposeResult['collisions'] = [];
  const skipped: ComposeResult['skipped'] = [];
  for (const { name, reason } of dropped) {
    if (name === '') skipped.push({ item: NO_NAME, reason });
    else collisions.push({ name: displayName(name), with: orgLower.has(name.toLowerCase()) ? 'org' : 'bundled' });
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

function composeHosts(source: NormalizedProfile | null, accepted: Set<Category>, existing: NormalizedProfile | undefined): { hosts: string[]; added: string[] } {
  if (source === null) return { hosts: existing?.hosts ?? [NO_HOST_LIMIT], added: [] };
  const list = source.hosts;
  if (list === null || list.includes(NO_HOST_LIMIT)) return { hosts: [NO_HOST_LIMIT], added: [] };
  const base = accepted.size > 0 ? list : [];
  const held = new Set(base.map((host) => host.toLowerCase()));
  const added = requiredEgressHosts().filter((host) => !held.has(host.toLowerCase()));
  return { hosts: [...base, ...added], added: added.map(displayName) };
}

function composeLayout(source: NormalizedProfile | null, accepted: Set<Category>, existing: NormalizedProfile | undefined): ProfileLayout {
  if (existing) return existing.layout;
  return source?.layout === 'v2' && accepted.size > 0 ? 'v2' : 'flat';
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
  managed: { org: Record<string, unknown>[]; bundled: Record<string, unknown>[] },
  existingCodemie?: NormalizedProfile
): ComposeResult {
  const result: ComposeResult = {
    shape: {},
    imported: { mcp: [], marketplaces: [], settings: [] },
    skipped: [],
    collisions: [],
    addedHosts: [],
    markerLossWarning: [],
  };

  let mcpServers = [...(existingCodemie?.mcpServers ?? [])];
  let marketplaces = [...(existingCodemie?.marketplaces ?? [])];
  let switches = { ...(existingCodemie?.switches ?? {}) };
  let other = [...(existingCodemie?.other ?? [])];

  if (source !== null) {
    if (accepted.has('mcp')) {
      const outcome = importMcp(source, managed);
      mcpServers = mergeByKey(mcpServers, outcome.servers, (server) => String(server.name));
      result.imported.mcp = outcome.imported;
      result.collisions.push(...outcome.collisions);
      result.skipped.push(...outcome.skipped);
    }

    if (accepted.has('plugins')) {
      marketplaces = mergeByKey(marketplaces, source.marketplaces, (entry) => JSON.stringify(entry));
      switches = { ...switches, ...source.switches };
      result.imported.marketplaces = source.marketplaces.map(marketplaceName);
      for (const path of source.unrecognisedPlugin) {
        result.skipped.push({ item: displayName(path), reason: 'plugin setting this tool does not recognise; not copied' });
      }
    } else {
      const held = new Set(marketplaces.map((entry) => JSON.stringify(entry)));
      const lost = source.marketplaces.filter((entry) => !held.has(JSON.stringify(entry))).map(marketplaceName);
      result.markerLossWarning = [...lost, ...source.unrecognisedPlugin.map(displayName)];
    }

    if (accepted.has('settings')) {
      const carried: { path: string; value: unknown }[] = [];
      for (const setting of source.other) {
        if (containsSealedValue(setting.value)) {
          result.skipped.push({ item: displayName(setting.path), reason: 'sealed value Desktop encrypted for the source profile; it cannot be copied' });
        } else {
          carried.push(setting);
        }
      }
      other = mergeByKey(other, carried, (setting) => setting.path);
      result.imported.settings = carried.map(({ path }) => displayName(path));
      for (const path of source.skippedOwned) {
        result.skipped.push({ item: displayName(path), reason: "gateway setting, CodeMie's" });
      }
    }
  } else {
    switches = {
      userMarketplaces: switches.userMarketplaces ?? true,
      userPlugins: switches.userPlugins ?? true,
    };
  }

  const { hosts, added } = composeHosts(source, accepted, existingCodemie);
  result.addedHosts = added;
  result.shape = {
    layout: composeLayout(source, accepted, existingCodemie),
    mcpServers,
    hosts,
    marketplaces,
    switches,
    other,
  };
  return result;
}
