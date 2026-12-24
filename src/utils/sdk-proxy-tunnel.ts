/**
 * SDK proxy tunnel
 *
 * The CodeMie SDK pins an axios release that forwards HTTPS requests to an HTTP
 * proxy as plain requests instead of opening a CONNECT tunnel, which corporate
 * proxies can answer with an endless redirect. Route those requests through the
 * same proxy agent the rest of the CLI uses.
 */

import axios, { type AxiosAdapter, type InternalAxiosRequestConfig } from 'axios';
import { getProxyAgentForUrl } from '@/utils/system-proxy.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

const WRAPPED = Symbol.for('codemie.sdkProxyTunnel');

async function useTunnel(config: InternalAxiosRequestConfig): Promise<void> {
  if (config.proxy !== undefined) {
    return;
  }
  const target = axios.getUri(config);
  if (!target.startsWith('https://')) {
    return;
  }
  const agent = await getProxyAgentForUrl(new URL(target));
  if (agent) {
    config.httpsAgent = agent;
    config.proxy = false;
  }
}

/**
 * Wrap the public axios default adapter so proxied HTTPS requests use CONNECT.
 *
 * Like the network error capture, this applies to instances created afterwards,
 * so call it before `new CodeMieClient`. Idempotent. Failures are logged at
 * debug level and leave axios untouched.
 */
export function installSdkProxyTunnel(): void {
  try {
    const current = axios.defaults.adapter;
    if (typeof current === 'function' && (current as unknown as Record<symbol, boolean>)[WRAPPED]) {
      return;
    }
    const resolved = axios.getAdapter(current);
    const wrapped = (async (config: InternalAxiosRequestConfig) => {
      await useTunnel(config);
      return resolved(config);
    }) as AxiosAdapter;
    // Keep the marks of earlier wrappers so their install stays idempotent too.
    if (typeof current === 'function') {
      Object.assign(wrapped, current);
    }
    (wrapped as unknown as Record<symbol, boolean>)[WRAPPED] = true;
    axios.defaults.adapter = wrapped;
  } catch (err) {
    logger.debug('SDK proxy tunnel not installed', ...sanitizeLogArgs({ error: String(err) }));
  }
}
