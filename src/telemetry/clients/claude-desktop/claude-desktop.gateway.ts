/**
 * Claude Desktop's applied inference config, read as the gateway it points at: the one rule of what a CodeMie
 * gateway config is (a gateway config with a loopback URL) for the connector's writer, its disconnect and every
 * reader of whether Desktop is connected.
 */

import { CLAUDE_DESKTOP, clientOfGatewayKey } from '@/providers/plugins/sso/proxy/proxy-clients.js';
import { getClaudeDesktopBaseDir } from '@/telemetry/clients/claude-desktop/claude-desktop.paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import {
  appliedConfigId,
  isLoopbackGatewayUrl,
  normalizeProfile,
} from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { readAppliedProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.library.js';

// The profile module owns these two; they stay importable from here for the readers that always took them from here.
export { appliedConfigId, isLoopbackGatewayUrl };

/**
 * The loopback gateway Desktop's applied config points at: its port and the key Desktop sends, or `sealed` when
 * Desktop has sealed the key (only Desktop opens it, so it neither proves nor refutes whose key it is).
 */
export interface DesktopGateway {
  port: number;
  apiKey?: string;
  sealed?: true;
}

/**
 * A gateway config pointing at a loopback address: the shape `connect` writes, as opposed to a user's own gateway.
 * Either profile layout.
 */
export function isCodeMieGatewayConfig(config: Record<string, unknown>): boolean {
  const shape = normalizeProfile(config);
  return shape.provider === 'gateway' && isLoopbackGatewayUrl(shape.gatewayUrl);
}

/**
 * The gateway of a parsed Desktop config entry (either layout) when it is a CodeMie gateway config whose URL has a
 * port, else null. A sealed key is returned as `sealed`, never as `apiKey`. Reads no credential kind; never throws.
 */
export function desktopGatewayOfEntry(config: unknown): DesktopGateway | null {
  const shape = normalizeProfile(config);
  if (shape.provider !== 'gateway' || !isLoopbackGatewayUrl(shape.gatewayUrl)) return null;
  const port = Number.parseInt(new URL(shape.gatewayUrl as string).port, 10);
  if (!Number.isInteger(port) || port <= 0) return null;
  if (shape.keyKind === 'sealed') return { port, sealed: true };
  return shape.gatewayKey === undefined ? { port } : { port, apiKey: shape.gatewayKey };
}

/**
 * What Desktop's applied entry is, from one read, for the readers that must tell apart what `gateway` and
 * `namesGateway` lump together: no applied entry, one that cannot be read, a loopback gateway profile (CodeMie's
 * gateway or an earlier connect's), a gateway profile on another URL that was read (the user's own), or a profile of
 * another provider.
 */
export type DesktopAppliedKind = 'none' | 'unreadable' | 'loopback-gateway' | 'foreign-gateway' | 'other-provider';

/** Desktop's applied config as one read tells it: its CodeMie gateway, and whether it names a gateway at all. */
export interface DesktopGatewayState {
  gateway: DesktopGateway | null;
  /**
   * The applied entry's inference provider is a gateway, whatever its URL; false with no `_meta.json`, no
   * `appliedId`, no applied entry file or another provider; true when the index could not be read, an `appliedId`
   * that is not a safe file name included, or the applied entry cannot be parsed (what cannot be read is not taken
   * for "no gateway"). An unreadable entry is told apart by {@link readDesktopAppliedState}.
   */
  namesGateway: boolean;
}

/** {@link DesktopGatewayState} with the distinct kind of the applied entry. */
export interface DesktopAppliedState extends DesktopGatewayState {
  applied: DesktopAppliedKind;
}

/**
 * Desktop's applied config (`configLibrary/_meta.json` → `<appliedId>.json`, either layout) from one read: its
 * gateway as {@link readDesktopGatewayConfig} gives it, whether it names a gateway, and what kind of entry it is.
 * Never throws.
 */
export async function readDesktopAppliedState(baseDir?: string): Promise<DesktopAppliedState> {
  let read: Awaited<ReturnType<typeof readAppliedProfile>>;
  try {
    read = await readAppliedProfile(baseDir ?? getClaudeDesktopBaseDir());
  } catch (error) {
    // No Desktop directory on this platform: nothing can be read, and what cannot be read is not "no gateway"
    logger.debug('[claude-desktop] Claude Desktop gateway not readable', ...sanitizeLogArgs(error));
    return { gateway: null, namesGateway: true, applied: 'unreadable' };
  }
  switch (read.kind) {
    case 'no-meta':
    case 'no-applied':
    case 'entry-missing':
      return { gateway: null, namesGateway: false, applied: 'none' };
    case 'meta-unreadable':
    case 'unsafe-id':
      // What cannot be read is not taken for "no gateway": an index or `appliedId` that cannot be used names one
      return { gateway: null, namesGateway: true, applied: 'unreadable' };
    case 'entry-unreadable':
      // What cannot be read is not taken for "no gateway" here either; the kind still tells it from an unreadable index
      return { gateway: null, namesGateway: true, applied: 'unreadable' };
    case 'entry': {
      const gateway = desktopGatewayOfEntry(read.raw);
      const namesGateway = read.shape.provider === 'gateway';
      const applied: DesktopAppliedKind = gateway ? 'loopback-gateway'
        : namesGateway ? (isLoopbackGatewayUrl(read.shape.gatewayUrl) ? 'loopback-gateway' : 'foreign-gateway')
          : 'other-provider';
      return { gateway, namesGateway, applied };
    }
  }
}

/** {@link readDesktopAppliedState} without the kind: the two values the connected readers take. Never throws. */
export async function readDesktopGatewayState(baseDir?: string): Promise<DesktopGatewayState> {
  const { gateway, namesGateway } = await readDesktopAppliedState(baseDir);
  return { gateway, namesGateway };
}

/**
 * The gateway of Desktop's applied config (`configLibrary/_meta.json` → `<appliedId>.json`), as
 * `desktopGatewayOfEntry` reads it, else null: no applied config or an unsafe `appliedId`, another config,
 * anything unreadable, an unsupported platform. Never throws.
 */
export async function readDesktopGatewayConfig(baseDir?: string): Promise<DesktopGateway | null> {
  return (await readDesktopGatewayState(baseDir)).gateway;
}

/**
 * Desktop pointed at a local proxy of gateway key `key`: on any loopback port, with the shared key or
 * `claude-desktop`'s, or with a sealed key (the loopback gateway alone then decides).
 */
export function isDesktopPointedAtLocalProxy(gateway: DesktopGateway | null, key: string): boolean {
  if (!gateway) return false;
  if (gateway.sealed) return true;
  if (gateway.apiKey === undefined) return false;
  const named = clientOfGatewayKey(`Bearer ${gateway.apiKey}`, key);
  return named !== null && (named.client === undefined || named.client === CLAUDE_DESKTOP);
}

/** Desktop connected to the daemon of gateway key `key` on `port`: pointed at a local proxy, on that port. */
export function isDesktopConnectedTo(gateway: DesktopGateway | null, key: string, port: number): boolean {
  return gateway?.port === port && isDesktopPointedAtLocalProxy(gateway, key);
}
