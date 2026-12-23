/**
 * Version Gate Plugin
 * Priority: 90 (response-side; after the session expiry's relabeling at 11, before session sync at 100)
 *
 * The CodeMie gateway rejects CLIs below its supported floor with HTTP 426 and a fixed
 * remediation hint ("npm install -g @codemieai/code"). For a CodeMie Connect-managed runtime
 * that hint targets the wrong component: the gated tree carries the `codemie-connect.json`
 * marker and never self-updates (utils/cli-updater.ts) — only the Connect app may move it —
 * and the global npm package the hint installs is a different, PATH-shadowed component. The
 * hint is also self-defeating: the npm install it suggests puts a second `codemie` on PATH,
 * which flips CodeMie Connect's update schedule to notify-only (codemie-connect
 * src-tauri/src/updates/mod.rs, the `!f.cli.own` branch).
 *
 * This plugin keeps the 426 — the gate is real and must stay visible to the agent — and
 * appends guidance that matches the install type the marker already tells us. The required
 * version is cached for `codemie doctor` (utils/version-gate-cache.ts) so it can flag a
 * below-floor runtime offline.
 *
 * SOLID: single responsibility = 426 guidance only; every other status, and every 426 that is
 *        not the version gate, passes through untouched.
 * KISS: the decision is a pure function (`versionGateGuidance`); the interceptor only reads,
 *        annotates, and swaps.
 *
 * Body handling mirrors routing-header-injector.plugin.ts: a compressed body is decompressed
 * before matching, and the rewritten response drops `content-encoding`; a body that cannot be
 * decoded, or that is not the expected {"detail": …} shape, passes on with its original bytes.
 * The decompression helpers are kept private here rather than imported from that plugin: each
 * stays self-contained, and the two act on different response families.
 */

import { IncomingMessage } from 'http';
import { brotliDecompress, gunzip, inflate } from 'zlib';
import { ProxyPlugin, PluginContext, ProxyInterceptor, UpstreamResponseTools } from './types.js';
import { ProxyContext } from '../proxy-types.js';
import { logger } from '../../../../../utils/logger.js';
import { sanitizeLogArgs } from '../../../../../utils/security.js';
import { isCodemieConnectInstall } from '../../../../../utils/cli-updater.js';
import { writeVersionGateCache, type VersionGateInstall } from '../../../../../utils/version-gate-cache.js';

/** The gateway's version-gate detail, e.g. "Unsupported CodeMie CLI version '0.16.8'. …". */
export const VERSION_GATE_DETAIL = /Unsupported CodeMie CLI version/i;
/** "…upgrade to CodeMie CLI 0.17.2 or higher…" → the required floor, when the detail names one. */
export const REQUIRED_VERSION = /upgrade to CodeMie CLI ([0-9]+\.[0-9]+\.[0-9]+)/i;

/** Caps the memory a decoded body may take; a gateway error detail is a few hundred bytes. */
export const MAX_DECODED_BODY_BYTES = 65536;
const DECODABLE_ENCODINGS = new Set(['br', 'gzip', 'x-gzip', 'deflate']);

export interface VersionGateGuidance {
  /** Guidance appended to the original detail; install-type aware. */
  text: string;
  install: VersionGateInstall;
  requiredVersion?: string;
}

/**
 * Decide the guidance for a 426 body. Pure: the install type is passed in, so tests need no
 * filesystem and production keeps one decision point. Returns null when the body is not the
 * gateway's version gate.
 */
export function versionGateGuidance(input: {
  body: string;
  connectManaged: boolean;
}): VersionGateGuidance | null {
  if (!VERSION_GATE_DETAIL.test(input.body)) return null;
  const requiredVersion = input.body.match(REQUIRED_VERSION)?.[1];
  const install: VersionGateInstall = input.connectManaged ? 'connect-managed' : 'standalone';
  const text = input.connectManaged
    ? 'This CodeMie CLI is managed by CodeMie Connect: the npm command cannot change this ' +
      'component. Update the runtime from the CodeMie Connect app (menu bar → updates), or ' +
      'reinstall CodeMie Connect.' +
      (requiredVersion ? ` The runtime must be ${requiredVersion} or higher.` : '')
    : 'Run: npm install -g @codemieai/code  — or: codemie self-update' +
      (requiredVersion ? ` (requires ${requiredVersion} or higher)` : '');
  return { text, install, requiredVersion };
}

export class VersionGatePlugin implements ProxyPlugin {
  id = '@codemie/proxy-version-gate';
  name = 'Version Gate';
  version = '1.0.0';
  priority = 90;

  async createInterceptor(_context: PluginContext): Promise<ProxyInterceptor> {
    return new VersionGateInterceptor();
  }
}

class VersionGateInterceptor implements ProxyInterceptor {
  name = 'version-gate';

  async onUpstreamResponse(
    context: ProxyContext,
    response: IncomingMessage,
    tools: UpstreamResponseTools
  ): Promise<IncomingMessage> {
    // The status check comes first: every other response is forwarded without its body read.
    if (response.statusCode !== 426) return response;

    let body: Buffer;
    try {
      body = await tools.readBody(response);
    } catch (error) {
      logger.debug(`[${this.name}] Reading the 426 response failed, forwarding original response:`, error);
      return response;
    }

    // The body is drained from here on: every path answers with a response built from a buffer.
    const encoding = compressionOf(response.headers);
    let text = body.toString('utf-8');
    if (encoding) {
      if (!DECODABLE_ENCODINGS.has(encoding)) {
        logger.debug(`[${this.name}] Not annotating the 426 response: unknown "${encoding}" encoding`);
        return tools.fromBuffer(response, body);
      }
      try {
        text = (await decompressBody(encoding, body)).toString('utf-8');
      } catch (error) {
        logger.debug(
          `[${this.name}] Not annotating the 426 response: decompression failed (${String(error)})`
        );
        return tools.fromBuffer(response, body);
      }
    }

    let connectManaged = false;
    try {
      connectManaged = await isCodemieConnectInstall();
    } catch {
      // Marker unreadable → behave as standalone (the conservative, pre-existing guidance).
    }
    const guidance = versionGateGuidance({ body: text, connectManaged });
    // A 426 of another kind: pass the original bytes on, in their original encoding.
    if (!guidance) return tools.fromBuffer(response, body);

    // Annotate: keep the status and the original detail; append the install-type-aware guidance.
    try {
      const parsed = JSON.parse(text) as { detail?: unknown };
      if (typeof parsed.detail !== 'string') {
        return tools.fromBuffer(response, body);
      }
      parsed.detail = `${parsed.detail}\n\n${guidance.text}`;
      const annotated = Buffer.from(JSON.stringify(parsed), 'utf-8');
      // Best-effort cache for `codemie doctor`; a failure here never changes the response.
      try {
        await writeVersionGateCache({
          requiredVersion: guidance.requiredVersion,
          install: guidance.install,
        });
      } catch (error: unknown) {
        logger.debug(`[${this.name}] Caching the version requirement failed`, error);
      }
      const rewritten = tools.fromBuffer(response, annotated);
      if (encoding) {
        delete rewritten.headers['content-encoding'];
      }
      logger.info(
        `[${this.name}] Annotated the gateway's 426 for a ${guidance.install} install`,
        ...sanitizeLogArgs({
          requiredVersion: guidance.requiredVersion ?? null,
        })
      );
      return rewritten;
    } catch (error) {
      logger.debug(`[${this.name}] Annotating the 426 response failed, forwarding original body:`, error);
      return tools.fromBuffer(response, body);
    }
  }
}

/** The response's `content-encoding`, trimmed and lowercased; `''` for none or `identity`. */
function compressionOf(headers: IncomingMessage['headers']): string {
  const encoding = String(headers['content-encoding'] ?? '').trim().toLowerCase();
  return encoding === 'identity' ? '' : encoding;
}

/** Decompresses a body of a decodable `content-encoding`, failing past `MAX_DECODED_BODY_BYTES`. */
function decompressBody(encoding: string, body: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const done = (error: Error | null, result: Buffer): void =>
      error ? reject(error) : resolve(result);
    const options = { maxOutputLength: MAX_DECODED_BODY_BYTES };
    if (encoding === 'br') brotliDecompress(body, options, done);
    else if (encoding === 'deflate') inflate(body, options, done);
    else gunzip(body, options, done); // gzip and x-gzip
  });
}