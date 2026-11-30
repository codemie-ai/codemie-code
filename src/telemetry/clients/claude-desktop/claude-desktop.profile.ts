/**
 * Claude Desktop's gateway profiles, read through one key table: the two layouts a profile file comes in
 * (flat `inference*` keys, nested v2 objects), the library of profiles Desktop lists in `configLibrary/_meta.json`,
 * whose profile is CodeMie's, and the one emitter that builds a profile. Nothing else in the repository names a
 * profile key, except the plugin-layer Bedrock resolver (a documented duplicate pinned by a test). Reads only; the
 * only write-shaped function, {@link writeProfile}, builds an object and touches no file.
 */

import { createHash } from 'node:crypto';
import { access, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { isSafeSessionId } from '@/agents/core/session-id.js';
import { CLAUDE_DESKTOP, clientOfGatewayKey } from '@/providers/plugins/sso/proxy/proxy-clients.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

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
  keyKind: ProfileKeyKind;
  mcpServers: Record<string, unknown>[];
  /** The egress host list; null when the profile holds none (or one that cannot be read). */
  hosts: string[] | null;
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

export interface LibraryProfile {
  name: string;
  raw: unknown;
  shape: NormalizedProfile;
  /** SHA-256 of the file's text, to tell a later read that the file changed. */
  hash: string;
}

export interface Library {
  baseDir: string;
  libDir: string;
  meta: ConfigMeta;
  profiles: Map<string, LibraryProfile>;
}

const SEALED_KEY_PREFIX = '__sealed__:';
const CODEMIE_PROFILE_NAME = 'CodeMie Proxy';
const META_FILE = '_meta.json';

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
 * Keys no real Desktop profile has confirmed yet. One candidate per layout, nothing else in the repository names them.
 * The flat marketplace key, both switch keys per layout and the switch value form are guesses; the v2 auth-scheme
 * path (an owned, ignored setting) is a guess too, and so are the v2 paths of sign-in, Bedrock and the model list,
 * which are not named here at all: anything under `inference`/`models` that is not mapped is skipped as owned.
 */
// UNCONFIRMED: merge gate. Confirm against a real Desktop gateway profile with marketplaces and both switches, in each
// layout, committed as a fixture, before merging. Until then an unmapped key or path containing `marketplace` or
// `plugin` is named (`unrecognisedPlugin`) rather than copied silently.
export const UNCONFIRMED_KEYS = {
  flat: {
    marketplaces: 'pluginMarketplaces',
    userMarketplaces: 'allowUserMarketplaces',
    userPlugins: 'allowUserPlugins',
  },
  v2: {
    userMarketplaces: 'plugins.allowUserMarketplaces',
    userPlugins: 'plugins.allowUserPlugins',
    authScheme: 'inference.credential.scheme',
  },
} as const;

function isRecord(value: unknown): value is Record<string, unknown> {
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
): Pick<NormalizedProfile, 'mcpServers' | 'hosts' | 'listForm'> {
  const formOf = (value: unknown): 'string' | 'array' =>
    typeof value === 'string' ? 'string' : Array.isArray(value) ? 'array' : absentForm;
  const mcp = parseListValue(mcpRaw);
  return {
    mcpServers: mcp.parsed ? mcp.servers.filter(isRecord) : [],
    hosts: hostsRaw === undefined || hostsRaw === null ? null : toStringList(parseListValue(hostsRaw)),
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
  localKey: string | undefined
): void {
  shape.provider = providerOf(provider);
  if (typeof baseUrl === 'string') shape.gatewayUrl = baseUrl;
  const sealed = typeof apiKey === 'string' && isSealedKey(apiKey);
  if (typeof apiKey === 'string' && !sealed) shape.gatewayKey = apiKey;
  shape.keyKind = keyKindOf(shape.gatewayKey, localKey, sealed);
  if (typeof discovery === 'boolean') shape.modelDiscovery = discovery;
}

function normalizeFlat(raw: Record<string, unknown>, localKey: string | undefined): NormalizedProfile {
  const shape = emptyShape('flat');
  readConnection(shape, raw[FLAT_KEYS.provider], raw[FLAT_KEYS.baseUrl], raw[FLAT_KEYS.apiKey], raw[FLAT_KEYS.modelDiscovery], localKey);
  Object.assign(shape, readLists(raw[FLAT_KEYS.mcp], raw[FLAT_KEYS.hosts], 'string'));

  const known = new Set<string>([
    FLAT_KEYS.provider, FLAT_KEYS.baseUrl, FLAT_KEYS.apiKey, FLAT_KEYS.authScheme, FLAT_KEYS.credentialKind,
    FLAT_KEYS.modelDiscovery, FLAT_KEYS.hosts, FLAT_KEYS.mcp,
  ]);
  const flat = UNCONFIRMED_KEYS.flat;
  const marketplaces = raw[flat.marketplaces];
  if (Array.isArray(marketplaces)) shape.marketplaces = marketplaces;
  else if (marketplaces !== undefined) shape.unrecognisedPlugin.push(flat.marketplaces);
  if (raw[flat.userMarketplaces] !== undefined) shape.switches.userMarketplaces = raw[flat.userMarketplaces];
  if (raw[flat.userPlugins] !== undefined) shape.switches.userPlugins = raw[flat.userPlugins];
  for (const key of [flat.marketplaces, flat.userMarketplaces, flat.userPlugins]) known.add(key);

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
    localKey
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
 * Whose profile this is. The record's id first (when the profile still holds a loopback gateway and the local or a
 * sealed key); the exact name "CodeMie Proxy" only when no record exists; any other loopback gateway profile is
 * legacy (an earlier connect's, never a source or restore target); a non-loopback gateway is the user's. Never reads
 * the auth scheme.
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
  if (record === null && name === CODEMIE_PROFILE_NAME && (loopbackGateway || shape.provider === undefined)) return 'codemie';
  if (loopbackGateway) return 'legacy';
  if (shape.provider === 'gateway' && shape.gatewayUrl !== undefined) return 'user';
  return 'other';
}

function hashOf(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function readJsonObject(path: string, what: string): Promise<{ raw: Record<string, unknown>; text: string }> {
  let text: string;
  try {
    text = await readFile(path, 'utf-8');
  } catch (error) {
    throw new ConfigurationError(`${what} at ${path} cannot be read: ${describeError(error)}. No file was changed.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new ConfigurationError(`${what} at ${path} is not valid JSON: ${describeError(error)}. No file was changed.`);
  }
  if (!isRecord(parsed)) {
    throw new ConfigurationError(`${what} at ${path} is not a JSON object. No file was changed.`);
  }
  return { raw: parsed, text };
}

/**
 * Desktop's profile library, read once and strictly: the index and every profile it lists. An index or a listed file
 * that is missing, unreadable, not JSON or not an object, and an id that is not a safe file name, is a
 * `ConfigurationError` naming the file; nothing is written. No index at all is an empty library.
 */
export async function readLibrary(baseDir: string, localKey?: string): Promise<Library> {
  const libDir = join(baseDir, 'configLibrary');
  const metaPath = join(libDir, META_FILE);
  if (!(await fileExists(metaPath))) return { baseDir, libDir, meta: {}, profiles: new Map() };
  const metaRead = await readJsonObject(metaPath, 'Claude Desktop config index');
  const meta = metaRead.raw as ConfigMeta;
  const entries: unknown = meta.entries;
  if (entries !== undefined && !Array.isArray(entries)) {
    throw new ConfigurationError(`Claude Desktop config index at ${metaPath} has entries that are not a list. No file was changed.`);
  }

  const profiles = new Map<string, LibraryProfile>();
  for (const entry of (entries ?? []) as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string') {
      throw new ConfigurationError(`Claude Desktop config index at ${metaPath} lists an entry without an id. No file was changed.`);
    }
    const path = profilePath(libDir, entry.id);
    const { raw, text } = await readJsonObject(path, 'Claude Desktop profile');
    profiles.set(entry.id, {
      name: typeof entry.name === 'string' ? entry.name : '',
      raw,
      shape: normalizeProfile(raw, localKey),
      hash: hashOf(text),
    });
  }
  return { baseDir, libDir, meta, profiles };
}

/** False only when `path` does not exist; any other failure to reach it is left for the read that follows to report. */
async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ENOENT';
  }
}

/** What one read of Desktop's applied entry found; never throws. */
export type AppliedProfile =
  | { kind: 'no-meta' | 'meta-unreadable' | 'no-applied' | 'unsafe-id' | 'entry-missing' | 'entry-unreadable' }
  | { kind: 'entry'; id: string; path: string; raw: Record<string, unknown>; shape: NormalizedProfile };

/**
 * Desktop's applied entry (`_meta.json` → `appliedId` → `<appliedId>.json`) from one read, with every way it can fail
 * told apart: no index, an index that does not parse, an index without an `appliedId`, an `appliedId` that is not a
 * safe file name, an entry that is missing, an entry that is unreadable or not an object. Never throws.
 */
export async function readAppliedProfile(baseDir: string, localKey?: string): Promise<AppliedProfile> {
  const libDir = join(baseDir, 'configLibrary');
  let meta: unknown;
  try {
    meta = JSON.parse(await readFile(join(libDir, META_FILE), 'utf-8'));
  } catch (error) {
    logger.debug('[claude-desktop] Claude Desktop config index not readable', ...sanitizeLogArgs(error));
    return { kind: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'no-meta' : 'meta-unreadable' };
  }
  if (!isRecord(meta) || meta.appliedId === undefined) return { kind: 'no-applied' };
  const id = appliedConfigId(meta);
  if (!id) return { kind: 'unsafe-id' };
  const path = join(libDir, `${id}.json`);
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path, 'utf-8'));
  } catch (error) {
    logger.debug('[claude-desktop] Claude Desktop applied entry not readable', ...sanitizeLogArgs(error));
    return { kind: (error as NodeJS.ErrnoException)?.code === 'ENOENT' ? 'entry-missing' : 'entry-unreadable' };
  }
  if (!isRecord(raw)) return { kind: 'entry-unreadable' };
  return { kind: 'entry', id, path, raw, shape: normalizeProfile(raw, localKey) };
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
 * `$schemaVersion`; flat writes JSON strings unless `existing` holds that list as an array. Builds an object and
 * writes no file.
 */
export function writeProfile(shape: Partial<NormalizedProfile>, layout: ProfileLayout, existing?: unknown): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const existingRecord = isRecord(existing) ? existing : {};
  const listValue = (items: unknown[], existingValue: unknown): unknown =>
    layout === 'v2' || Array.isArray(existingValue) ? items : JSON.stringify(items);
  const flat = UNCONFIRMED_KEYS.flat;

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
  if (shape.marketplaces?.length) out[flat.marketplaces] = shape.marketplaces;
  if (shape.switches?.userMarketplaces !== undefined) out[flat.userMarketplaces] = shape.switches.userMarketplaces;
  if (shape.switches?.userPlugins !== undefined) out[flat.userPlugins] = shape.switches.userPlugins;
  for (const { path, value } of shape.other ?? []) {
    if (!isOwnedFlatKey(path)) out[path] = value;
  }
  return out;
}
