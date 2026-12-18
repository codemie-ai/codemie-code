/**
 * Claude Desktop's gateway profiles, read through one key table: the two layouts a profile file comes in
 * (flat `inference*` keys, nested v2 objects), the shape of the index `configLibrary/_meta.json`
 * (the library reader is `claude-desktop.library.ts`), whose profile is CodeMie's, and the one emitter that builds a profile. Nothing else in the repository names a
 * profile key, except the plugin-layer Bedrock resolver (a documented duplicate pinned by a test). Reads only; the
 * only write-shaped function, {@link writeProfile}, builds an object and touches no file.
 */

import { dirname, join, resolve } from 'node:path';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { CLAUDE_DESKTOP, clientOfGatewayKey } from '@/providers/plugins/sso/proxy/proxy-clients.js';
import { ConfigurationError } from '@/utils/errors.js';

export type ProfileLayout = 'flat' | 'v2';
export type ProfileKind = 'codemie' | 'legacy' | 'user' | 'other';
export type ProfileKeyKind = 'sealed' | 'local' | 'plain' | 'none';

export interface NormalizedProfile {
  layout: ProfileLayout;
  provider?: string;
  gatewayUrl?: string;
  /** The gateway key as the profile holds it; never a sealed value (see `keyKind`). */
  gatewayKey?: string;
  modelDiscovery?: boolean;
  /** The credential kind the profile names (`static` for what connect writes); absent when it names none. */
  credentialKind?: string;
  keyKind: ProfileKeyKind;
  mcpServers: Record<string, unknown>[];
  /** True only when the MCP list is present but cannot be read: not the same as holding no servers. */
  mcpUnreadable?: boolean;
  /** How many MCP list entries are not server objects; omitted when none. Their text is never kept: it can hold secrets. */
  mcpDroppedCount?: number;
  /** The egress host list; null when the profile holds none, or one that cannot be read (see `hostsUnreadable`). */
  hosts: string[] | null;
  /** True only when a host list is present but cannot be read: not the same as holding none, which means no limit. */
  hostsUnreadable?: boolean;
  marketplaces: unknown[];
  switches: { userMarketplaces?: unknown; userPlugins?: unknown };
  /** Every unmapped, not CodeMie-owned setting, with its layout path. */
  other: { path: string; value: unknown }[];
  /** Paths under CodeMie-owned keys that the table does not map: listed, never copied. */
  skippedOwned: string[];
  /** Unmapped paths whose name says marketplace or plugin: named to the user, never copied silently. */
  unrecognisedPlugin: string[];
  listForm: { mcp: 'string' | 'array'; hosts: 'string' | 'array' };
}

export interface ConfigMetaEntry {
  id: string;
  name: string;
}

/** `configLibrary/_meta.json`; fields Desktop owns that this module does not know are kept as they are. */
export interface ConfigMeta {
  appliedId?: string;
  entries?: ConfigMetaEntry[];
  [key: string]: unknown;
}

const SEALED_KEY_PREFIX = '__sealed__:';
const CODEMIE_PROFILE_NAME = 'CodeMie Proxy';
export const META_FILE = '_meta.json';

/** Desktop's Bedrock parameters; kept in step with `BEDROCK.desktopKeyPrefix` of the Claude plugin (pinned by a test). */
export const DESKTOP_BEDROCK_KEY_PREFIX = 'inferenceBedrock';

/** The flat layout's keys of CodeMie's connection. Confirmed by what connect writes and Desktop loads. */
export const FLAT_KEYS = {
  provider: 'inferenceProvider',
  baseUrl: 'inferenceGatewayBaseUrl',
  apiKey: 'inferenceGatewayApiKey',
  authScheme: 'inferenceGatewayAuthScheme',
  credentialKind: 'inferenceCredentialKind',
  modelDiscovery: 'modelDiscoveryEnabled',
  hosts: 'coworkEgressAllowedHosts',
  mcp: 'managedMcpServers',
  /** The list of plugin marketplaces; its entries carry fields beyond source/repo and are copied whole. */
  marketplaces: 'allowedPluginMarketplaces',
  /** Booleans, default true: may users add their own marketplaces / upload their own plugins. */
  userMarketplaces: 'userPluginMarketplacesEnabled',
  userPlugins: 'userPluginUploadsEnabled',
  /** Every flat key with this prefix is CodeMie's: connection, sign-in, credential helper, Bedrock, model list. */
  ownedPrefix: 'inference',
} as const;

/** The v2 layout's paths (dotted), confirmed by the real v2 fixtures. */
export const V2_KEYS = {
  schemaVersion: '$schemaVersion',
  provider: 'inference.provider',
  baseUrl: 'inference.baseUrl',
  credentialKind: 'inference.credential.kind',
  apiKey: 'inference.credential.apiKey',
  modelDiscovery: 'models.discoveryEnabled',
  mcp: 'mcp.managedServers',
  hosts: 'workspace.allowedEgressHosts',
  marketplaces: 'plugins.marketplaces',
  /** Whole subtrees that are CodeMie's: every leaf under them that is not mapped above is skipped, never copied. */
  ownedRoots: ['inference', 'models'],
} as const;

/**
 * Keys no real Desktop profile has confirmed yet; nothing else in the repository names them.
 * The v2 switch keys and the switch value form are guesses; the v2 auth-scheme
 * path (an owned, ignored setting) is a guess too, and so are the v2 paths of sign-in, Bedrock and the model list,
 * which are not named here at all: anything under `inference`/`models` that is not mapped is skipped as owned.
 */
// UNCONFIRMED: merge gate. Confirm against a real Desktop gateway profile with marketplaces and both switches, in each
// layout, committed as a fixture, before merging. Until then an unmapped key or path containing `marketplace` or
// `plugin` is named (`unrecognisedPlugin`) rather than copied silently.
export const UNCONFIRMED_KEYS = {
  v2: {
    userMarketplaces: 'plugins.allowUserMarketplaces',
    userPlugins: 'plugins.allowUserPlugins',
    authScheme: 'inference.credential.scheme',
  },
} as const;

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSealedKey(value: string): boolean {
  return value.trimStart().startsWith(SEALED_KEY_PREFIX);
}

/** The `appliedId` of a parsed `_meta.json`, only when it is safe as a file name; else no applied config. */
export function appliedConfigId(meta: unknown): string | undefined {
  const appliedId = isRecord(meta) ? meta.appliedId : undefined;
  return typeof appliedId === 'string' && isSafeProfileId(appliedId) ? appliedId : undefined;
}

export function isLoopbackGatewayUrl(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  try {
    const { hostname } = new URL(value);
    return hostname === '127.0.0.1' || hostname === 'localhost' || hostname === '[::1]';
  } catch {
    return false;
  }
}

function isSafeProfileId(id: string): boolean {
  return isSafeSessionId(id) && id !== '.' && !id.includes('\0') && id.toLowerCase() !== '_meta';
}

/**
 * The file of profile `id` in `libDir`: the only way a profile id becomes a path. An id that is not a safe file name,
 * is `_meta` (the index's own name) or would resolve outside the library is a `ConfigurationError`. A profile file
 * that is a symbolic link is written through by the atomic writer, as the disconnect's remove does.
 */
export function profilePath(libDir: string, id: string): string {
  if (!isSafeProfileId(id)) {
    throw new ConfigurationError(
      `Claude Desktop profile id ${JSON.stringify(id)} listed in ${join(libDir, META_FILE)} is not a safe file name. ` +
      'No file was changed.'
    );
  }
  const path = resolve(libDir, `${id}.json`);
  if (dirname(path) !== resolve(libDir)) {
    throw new ConfigurationError(
      `Claude Desktop profile id ${JSON.stringify(id)} listed in ${join(libDir, META_FILE)} resolves outside the library. ` +
      'No file was changed.'
    );
  }
  return path;
}

/** Outcome of reading a stored list value: `parsed: false` is a value that was present but unreadable, never "empty". */
export type ParsedList = { parsed: true; servers: unknown[] } | { parsed: false };

/** A list key as a JSON string or a real array, in either layout. */
export function parseListValue(value: unknown): ParsedList {
  if (value === undefined || value === null) return { parsed: true, servers: [] };
  if (Array.isArray(value)) return { parsed: true, servers: value };
  if (typeof value !== 'string') return { parsed: false };
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? { parsed: true, servers: parsed } : { parsed: false };
  } catch {
    return { parsed: false };
  }
}

function getPath(root: Record<string, unknown>, path: string): unknown {
  let current: unknown = root;
  for (const segment of path.split('.')) {
    if (!isRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}

function setPath(root: Record<string, unknown>, path: string, value: unknown): void {
  const segments = path.split('.');
  let current = root;
  for (const segment of segments.slice(0, -1)) {
    const next = current[segment];
    if (isRecord(next)) {
      current = next;
    } else {
      const created: Record<string, unknown> = {};
      current[segment] = created;
      current = created;
    }
  }
  current[segments[segments.length - 1]] = value;
}

/** Every leaf path under `value` (arrays and scalars are leaves; an empty object is one leaf). */
function leafPaths(value: unknown, prefix: string): string[] {
  if (!isRecord(value) || Object.keys(value).length === 0) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => leafPaths(child, `${prefix}.${key}`));
}

function isPluginPath(path: string): boolean {
  const lower = path.toLowerCase();
  return lower.includes('marketplace') || lower.includes('plugin');
}

function keyKindOf(key: string | undefined, localKey: string | undefined, sealed: boolean): ProfileKeyKind {
  if (sealed) return 'sealed';
  if (key === undefined) return 'none';
  if (localKey !== undefined) {
    const named = clientOfGatewayKey(`Bearer ${key}`, localKey);
    if (named !== null && (named.client === undefined || named.client === CLAUDE_DESKTOP)) return 'local';
  }
  return 'plain';
}

function toStringList(parsed: ParsedList): string[] | null {
  return parsed.parsed ? parsed.servers.filter((item): item is string => typeof item === 'string') : null;
}

function readLists(
  mcpRaw: unknown,
  hostsRaw: unknown,
  absentForm: 'string' | 'array'
): Pick<NormalizedProfile, 'mcpServers' | 'mcpUnreadable' | 'mcpDroppedCount' | 'hosts' | 'hostsUnreadable' | 'listForm'> {
  const formOf = (value: unknown): 'string' | 'array' =>
    typeof value === 'string' ? 'string' : Array.isArray(value) ? 'array' : absentForm;
  const mcp = parseListValue(mcpRaw);
  const hosts = hostsRaw === undefined || hostsRaw === null ? null : toStringList(parseListValue(hostsRaw));
  const dropped = mcp.parsed ? mcp.servers.filter((entry) => !isRecord(entry)).length : 0;
  return {
    mcpServers: mcp.parsed ? mcp.servers.filter(isRecord) : [],
    ...(mcp.parsed ? {} : { mcpUnreadable: true }),
    ...(dropped > 0 ? { mcpDroppedCount: dropped } : {}),
    hosts,
    ...(hosts === null && hostsRaw !== undefined && hostsRaw !== null ? { hostsUnreadable: true } : {}),
    listForm: { mcp: formOf(mcpRaw), hosts: formOf(hostsRaw) },
  };
}

function providerOf(value: unknown): string | undefined {
  return value === undefined ? undefined : typeof value === 'string' ? value : String(value);
}

function emptyShape(layout: ProfileLayout): NormalizedProfile {
  return {
    layout,
    keyKind: 'none',
    mcpServers: [],
    hosts: null,
    marketplaces: [],
    switches: {},
    other: [],
    skippedOwned: [],
    unrecognisedPlugin: [],
    listForm: { mcp: layout === 'v2' ? 'array' : 'string', hosts: layout === 'v2' ? 'array' : 'string' },
  };
}

function addSetting(shape: NormalizedProfile, path: string, value: unknown): void {
  if (isPluginPath(path)) shape.unrecognisedPlugin.push(path);
  else shape.other.push({ path, value });
}

function readConnection(
  shape: NormalizedProfile,
  provider: unknown,
  baseUrl: unknown,
  apiKey: unknown,
  discovery: unknown,
  localKey: string | undefined,
  credentialKind?: unknown
): void {
  shape.provider = providerOf(provider);
  if (typeof credentialKind === 'string') shape.credentialKind = credentialKind;
  if (typeof baseUrl === 'string') shape.gatewayUrl = baseUrl;
  const sealed = typeof apiKey === 'string' && isSealedKey(apiKey);
  if (typeof apiKey === 'string' && !sealed) shape.gatewayKey = apiKey;
  shape.keyKind = keyKindOf(shape.gatewayKey, localKey, sealed);
  if (typeof discovery === 'boolean') shape.modelDiscovery = discovery;
}

function normalizeFlat(raw: Record<string, unknown>, localKey: string | undefined): NormalizedProfile {
  const shape = emptyShape('flat');
  readConnection(shape, raw[FLAT_KEYS.provider], raw[FLAT_KEYS.baseUrl], raw[FLAT_KEYS.apiKey], raw[FLAT_KEYS.modelDiscovery], localKey, raw[FLAT_KEYS.credentialKind]);
  Object.assign(shape, readLists(raw[FLAT_KEYS.mcp], raw[FLAT_KEYS.hosts], 'string'));

  const known = new Set<string>([
    FLAT_KEYS.provider, FLAT_KEYS.baseUrl, FLAT_KEYS.apiKey, FLAT_KEYS.authScheme, FLAT_KEYS.credentialKind,
    FLAT_KEYS.modelDiscovery, FLAT_KEYS.hosts, FLAT_KEYS.mcp,
  ]);
  const marketplaces = raw[FLAT_KEYS.marketplaces];
  if (marketplaces !== undefined) {
    const parsed = parseListValue(marketplaces);
    if (parsed.parsed) shape.marketplaces = parsed.servers;
    else shape.unrecognisedPlugin.push(FLAT_KEYS.marketplaces);
  }
  if (raw[FLAT_KEYS.userMarketplaces] !== undefined) shape.switches.userMarketplaces = raw[FLAT_KEYS.userMarketplaces];
  if (raw[FLAT_KEYS.userPlugins] !== undefined) shape.switches.userPlugins = raw[FLAT_KEYS.userPlugins];
  for (const key of [FLAT_KEYS.marketplaces, FLAT_KEYS.userMarketplaces, FLAT_KEYS.userPlugins]) known.add(key);

  for (const [key, value] of Object.entries(raw)) {
    if (known.has(key)) continue;
    if (key.startsWith(FLAT_KEYS.ownedPrefix)) shape.skippedOwned.push(key);
    else addSetting(shape, key, value);
  }
  return shape;
}

function normalizeV2(raw: Record<string, unknown>, localKey: string | undefined): NormalizedProfile {
  const shape = emptyShape('v2');
  readConnection(
    shape,
    getPath(raw, V2_KEYS.provider),
    getPath(raw, V2_KEYS.baseUrl),
    getPath(raw, V2_KEYS.apiKey),
    getPath(raw, V2_KEYS.modelDiscovery),
    localKey,
    getPath(raw, V2_KEYS.credentialKind)
  );
  Object.assign(shape, readLists(getPath(raw, V2_KEYS.mcp), getPath(raw, V2_KEYS.hosts), 'array'));

  const marketplaces = getPath(raw, V2_KEYS.marketplaces);
  if (Array.isArray(marketplaces)) shape.marketplaces = marketplaces;
  else if (marketplaces !== undefined) shape.unrecognisedPlugin.push(V2_KEYS.marketplaces);
  const v2 = UNCONFIRMED_KEYS.v2;
  const userMarketplaces = getPath(raw, v2.userMarketplaces);
  const userPlugins = getPath(raw, v2.userPlugins);
  if (userMarketplaces !== undefined) shape.switches.userMarketplaces = userMarketplaces;
  if (userPlugins !== undefined) shape.switches.userPlugins = userPlugins;

  const mapped = new Set<string>([
    V2_KEYS.provider, V2_KEYS.baseUrl, V2_KEYS.credentialKind, V2_KEYS.apiKey, V2_KEYS.modelDiscovery,
    V2_KEYS.mcp, V2_KEYS.hosts, V2_KEYS.marketplaces, v2.userMarketplaces, v2.userPlugins, v2.authScheme,
  ]);

  for (const [key, value] of Object.entries(raw)) {
    if (key === V2_KEYS.schemaVersion) continue;
    if ((V2_KEYS.ownedRoots as readonly string[]).includes(key)) {
      for (const path of leafPaths(value, key)) {
        if (!mapped.has(path)) shape.skippedOwned.push(path);
      }
    } else if (isRecord(value) && Object.keys(value).length > 0) {
      for (const [child, childValue] of Object.entries(value)) {
        const path = `${key}.${child}`;
        if (!mapped.has(path)) addSetting(shape, path, childValue);
      }
    } else {
      addSetting(shape, key, value);
    }
  }
  return shape;
}

/**
 * A profile file's content in either layout as one shape. `localKey` (the daemon's gateway key) lets the key kind be
 * `local`; without it a readable key is `plain`. Anything that is not an object reads as an empty flat profile.
 */
export function normalizeProfile(raw: unknown, localKey?: string): NormalizedProfile {
  if (!isRecord(raw)) return emptyShape('flat');
  const version = raw[V2_KEYS.schemaVersion];
  const isV2 = (typeof version === 'number' && version >= 2) || isRecord(raw.inference);
  return isV2 ? normalizeV2(raw, localKey) : normalizeFlat(raw, localKey);
}

/** The key kind of a shape under `localKey`: a sealed key stays sealed, a readable key is judged against the local one. */
function effectiveKeyKind(shape: NormalizedProfile, localKey: string): ProfileKeyKind {
  return shape.keyKind === 'sealed' ? 'sealed' : keyKindOf(shape.gatewayKey, localKey, false);
}

/**
 * True when a loopback gateway profile has the shape `connect` writes. A key CodeMie can read (the local key) is enough;
 * a sealed key cannot be read, so it only counts together with the rest of the written shape: static credentials, model
 * discovery on, and no host limit (`*`, or none). Another local gateway, such as the user's own proxy, can look the same
 * apart from that shape. Used for the no-record case only: the record's id and the name `CodeMie Proxy` decide before it.
 */
export function hasCodeMieShape(shape: NormalizedProfile, localKey: string): boolean {
  const kind = effectiveKeyKind(shape, localKey);
  if (kind === 'local') return true;
  if (kind !== 'sealed') return false;
  const unlimited = shape.hosts === null || (shape.hosts.length === 1 && shape.hosts[0] === '*');
  return shape.credentialKind === 'static' && shape.modelDiscovery === true && unlimited && shape.hostsUnreadable !== true;
}

/**
 * Whose profile this is. The record's id first (when the profile still holds a loopback gateway and the local or a
 * sealed key; its host list does not matter, so a profile that holds an imported list is still CodeMie's); the exact name
 * "CodeMie Proxy" when no record names a profile that exists; any other loopback gateway profile with the shape `connect`
 * writes is legacy (an earlier connect's, never a source or restore target); every other gateway profile is the user's,
 * a local gateway of their own included. Never reads the auth scheme.
 *
 * `record` is the state record, or null when there is none. A record that names no profile (`codemieProfileId: null`, as
 * after the recorded profile was dropped) leaves the name rule open like no record at all.
 */
export function classify(
  shape: NormalizedProfile,
  id: string,
  name: string,
  record: { codemieProfileId: string | null } | null,
  localKey: string
): ProfileKind {
  const loopbackGateway = shape.provider === 'gateway' && isLoopbackGatewayUrl(shape.gatewayUrl);
  if (record?.codemieProfileId === id && loopbackGateway) {
    const kind = effectiveKeyKind(shape, localKey);
    if (kind === 'local' || kind === 'sealed') return 'codemie';
  }
  const unclaimed = record === null || record.codemieProfileId === null;
  if (unclaimed && name === CODEMIE_PROFILE_NAME && (loopbackGateway || shape.provider === undefined)) return 'codemie';
  if (loopbackGateway && hasCodeMieShape(shape, localKey)) return 'legacy';
  if (shape.provider === 'gateway' && shape.gatewayUrl !== undefined) return 'user';
  return 'other';
}

/** A copy of a profile with its gateway key replaced, in whichever layout it is; every other field is untouched. */
export function withGatewayKey(raw: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = structuredClone(raw);
  if (normalizeProfile(raw).layout === 'v2') setPath(copy, V2_KEYS.apiKey, key);
  else copy[FLAT_KEYS.apiKey] = key;
  return copy;
}

function isOwnedFlatKey(key: string): boolean {
  return key.startsWith(FLAT_KEYS.ownedPrefix) || key === FLAT_KEYS.modelDiscovery || key === FLAT_KEYS.hosts || key === FLAT_KEYS.mcp;
}

function isOwnedV2Path(path: string): boolean {
  const [root] = path.split('.');
  return root === V2_KEYS.schemaVersion || (V2_KEYS.ownedRoots as readonly string[]).includes(root) ||
    path === V2_KEYS.mcp || path === V2_KEYS.hosts;
}

/**
 * The one emitter of a profile. The connection (gateway provider, URL, key, static credential, and in flat the bearer
 * scheme) is always written as CodeMie's; imported settings never override it. v2 writes lists as arrays and carries
 * `$schemaVersion`; flat writes the MCP and host lists as JSON strings unless `existing` holds that list as an array, and the marketplace list as an array unless `existing` holds it as a string. Builds an object and
 * writes no file.
 */
export function writeProfile(shape: Partial<NormalizedProfile>, layout: ProfileLayout, existing?: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const existingRecord = isRecord(existing) ? existing : {};
  const listValue = (items: unknown[], existingValue: unknown): unknown =>
    layout === 'v2' || Array.isArray(existingValue) ? items : JSON.stringify(items);

  if (layout === 'v2') {
    out[V2_KEYS.schemaVersion] = 2;
    setPath(out, V2_KEYS.provider, shape.provider);
    setPath(out, V2_KEYS.baseUrl, shape.gatewayUrl);
    setPath(out, V2_KEYS.credentialKind, 'static');
    setPath(out, V2_KEYS.apiKey, shape.gatewayKey);
    if (shape.modelDiscovery !== undefined) setPath(out, V2_KEYS.modelDiscovery, shape.modelDiscovery);
    if (shape.mcpServers !== undefined) setPath(out, V2_KEYS.mcp, shape.mcpServers);
    if (shape.hosts) setPath(out, V2_KEYS.hosts, shape.hosts);
    if (shape.marketplaces?.length) setPath(out, V2_KEYS.marketplaces, shape.marketplaces);
    if (shape.switches?.userMarketplaces !== undefined) setPath(out, UNCONFIRMED_KEYS.v2.userMarketplaces, shape.switches.userMarketplaces);
    if (shape.switches?.userPlugins !== undefined) setPath(out, UNCONFIRMED_KEYS.v2.userPlugins, shape.switches.userPlugins);
    for (const { path, value } of shape.other ?? []) {
      if (!isOwnedV2Path(path)) setPath(out, path, value);
    }
    return out;
  }

  out[FLAT_KEYS.provider] = shape.provider;
  out[FLAT_KEYS.baseUrl] = shape.gatewayUrl;
  out[FLAT_KEYS.apiKey] = shape.gatewayKey;
  out[FLAT_KEYS.authScheme] = 'bearer';
  out[FLAT_KEYS.credentialKind] = 'static';
  if (shape.modelDiscovery !== undefined) out[FLAT_KEYS.modelDiscovery] = shape.modelDiscovery;
  if (shape.hosts) out[FLAT_KEYS.hosts] = listValue(shape.hosts, existingRecord[FLAT_KEYS.hosts]);
  if (shape.mcpServers !== undefined) out[FLAT_KEYS.mcp] = listValue(shape.mcpServers, existingRecord[FLAT_KEYS.mcp]);
  if (shape.marketplaces?.length) {
    const existingMarketplaces = existingRecord[FLAT_KEYS.marketplaces];
    out[FLAT_KEYS.marketplaces] = typeof existingMarketplaces === 'string' ? JSON.stringify(shape.marketplaces) : shape.marketplaces;
  }
  if (shape.switches?.userMarketplaces !== undefined) out[FLAT_KEYS.userMarketplaces] = shape.switches.userMarketplaces;
  if (shape.switches?.userPlugins !== undefined) out[FLAT_KEYS.userPlugins] = shape.switches.userPlugins;
  for (const { path, value } of shape.other ?? []) {
    if (!isOwnedFlatKey(path)) out[path] = value;
  }
  return out;
}
