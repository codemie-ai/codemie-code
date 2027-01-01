/**
 * CodeMie Proxy Daemon Entry Point
 *
 * Spawned as a detached process by `codemie proxy start`.
 * Starts CodeMieProxy on the requested port, writes state file, handles SIGTERM.
 * With `--mode local` it is the daemon of the local folder: no upstream, no profile, no credentials; it takes the
 * analytics endpoints into the local spool and answers 404 to everything else. With `--mode ingest` it is the daemon of
 * the credential-less collection: no upstream, no profile, no login; it spools into the ingest destination's segment,
 * and its forwarder sends to the ingest URL the background destination record names.
 */
import { parseArgs } from 'node:util';
import { readFile, writeFile, unlink, rename } from 'node:fs/promises';
import { CodeMieProxy } from '../providers/plugins/sso/index.js';
import type { ProxyConfig } from '../providers/plugins/sso/index.js';
import '../providers/plugins/sso/proxy/plugins/index.js'; // Auto-register core plugins
import { ClaudeDesktopTelemetryAdapter } from '../telemetry/clients/claude-desktop/ClaudeDesktopTelemetryAdapter.js';
import { DesktopTelemetryRuntime } from '../telemetry/runtime/DesktopTelemetryRuntime.js';
import { DesktopRepositoryResolver } from '../telemetry/runtime/DesktopRepositoryResolver.js';
import { getCurrentCliVersion } from '../utils/cli-updater.js';
import { logger } from '../utils/logger.js';
import { createErrorContext, getErrorMessage } from '../utils/errors.js';
import { sanitizeLogArgs } from '../utils/security.js';
import { parseProjectBinding } from '../utils/project-binding.js';
import { installSystemProxyDispatcher } from '../utils/system-proxy-dispatcher.js';
import { ProxyWatcher } from '../cli/commands/proxy/watcher.js';
import { DAEMON_CONSENT_PROTOCOL, daemonStartedAt, readConnectionRecord } from '../cli/commands/proxy/daemon-manager.js';
import { startAwaitingLoginListener, type AwaitingLoginListener } from '../cli/commands/proxy/awaiting-login-listener.js';
import { RESTART_FAILED_PREFIX, RESTART_IN_PROGRESS_REASON } from '../cli/commands/proxy/health-reasons.js';
import { heldRetentionMs } from '../providers/plugins/sso/proxy/plugins/otlp-spool/spool-config.js';
import { AuthenticationError } from '../providers/plugins/sso/proxy/proxy-errors.js';
import { resolveSSOAuth } from '../providers/plugins/sso/auth/index.js';
import { startDetachedSsoLogin, type DetachedLoginOutcome } from '../providers/plugins/sso/sso.detached-login.js';
import type { SignInOrigin } from '../providers/plugins/sso/proxy/request-origin.js';
import { sessionExpiredMessage } from '../providers/plugins/sso/proxy/plugins/sso-session-expiry.plugin.js';
import { markAnalyticsAuthInvalid } from '../utils/analytics-auth-status.js';
import { CLAUDE_DESKTOP, defaultClientOf } from '../providers/plugins/sso/proxy/proxy-clients.js';
import { getPluginRegistry } from '../providers/plugins/sso/proxy/plugins/registry.js';
import { GatewayKeyPlugin } from '../providers/plugins/sso/proxy/plugins/gateway-key.plugin.js';
import { LocalAnalyticsPlugin } from '../providers/plugins/sso/proxy/plugins/local-analytics.plugin.js';
import { OtlpPlugin } from '../providers/plugins/sso/proxy/plugins/otlp.plugin.js';
import { NoUpstreamPlugin } from '../providers/plugins/sso/proxy/plugins/no-upstream.plugin.js';
import { leadAdmits } from '../cli/commands/analytics/sync/policy.js';

const { values } = parseArgs({
  options: {
    'target-url':   { type: 'string' },
    'provider':     { type: 'string' },
    'profile':      { type: 'string' },
    'model':        { type: 'string' },
    'project':      { type: 'string' },
    'project-binding': { type: 'string' },
    'port':         { type: 'string' },
    'gateway-key':  { type: 'string' },
    'state-file':   { type: 'string' },
    'auth-method':  { type: 'string' },
    'sync-api-url': { type: 'string' },
    'sync-codemie-url': { type: 'string' },
    'mode':         { type: 'string' },
  },
  strict: false,
});

const mode = values['mode'] as string | undefined;
if (mode !== undefined && mode !== 'local' && mode !== 'ingest') {
  process.stderr.write(`[proxy-daemon] Invalid --mode value: ${mode}\n`);
  process.exit(1);
}
const local = mode === 'local';
const ingest = mode === 'ingest';

const targetUrl = values['target-url'] as string | undefined;
const stateFile = values['state-file'] as string | undefined;

if ((local || ingest) && (!values['gateway-key'] || !stateFile)) {
  process.stderr.write(`[proxy-daemon] --gateway-key and --state-file are required with --mode ${mode}\n`);
  process.exit(1);
}
if (!local && !ingest && (!targetUrl || !stateFile)) {
  process.stderr.write('[proxy-daemon] --target-url and --state-file are required\n');
  process.exit(1);
}

const portArg = values['port'] as string | undefined;
const parsedPort = portArg ? Number.parseInt(portArg, 10) : undefined;
if (parsedPort !== undefined && (!Number.isFinite(parsedPort) || parsedPort <= 0)) {
  process.stderr.write(`[proxy-daemon] Invalid --port value: ${portArg}\n`);
  process.exit(1);
}
const port = parsedPort;
const gatewayKey = (values['gateway-key'] as string | undefined) ?? 'codemie-proxy';
const profile    = (values['profile'] as string | undefined) ?? 'default';
const provider   = (values['provider'] as string | undefined) ?? 'ai-run-sso';
const model = values['model'] as string | undefined;
const project = values['project'] as string | undefined;
const projectBinding = parseProjectBinding(values['project-binding'] as string | undefined);
const authMethod = ((values['auth-method'] as string | undefined) ?? 'sso') as 'sso' | 'jwt';
const syncApiUrl = values['sync-api-url'] as string | undefined;
const syncCodeMieUrl = values['sync-codemie-url'] as string | undefined;

/**
 * The local daemon's config: no provider and no sync URL, so the proxy loads no credentials at its start; the target
 * is an empty string, as no request reaches an upstream. The lead's rule is read from the sync settings at each batch.
 */
async function localProxyConfig(): Promise<ProxyConfig> {
  return {
    targetApiUrl: '',
    port,
    host: '127.0.0.1',
    gatewayKey,
    version: (await getCurrentCliVersion()) ?? '0.0.0',
    localAnalyticsAdmits: () => leadAdmits(),
  };
}

/**
 * The ingest daemon's config: no provider and no sync URL, so the proxy loads no credentials at its start; the target
 * is an empty string, as no request reaches an upstream. Its intake spools into the ingest destination's segment, and
 * its forwarder reads the ingest URL from the background destination record.
 */
async function ingestProxyConfig(): Promise<ProxyConfig> {
  return {
    targetApiUrl: '',
    port,
    host: '127.0.0.1',
    gatewayKey,
    version: (await getCurrentCliVersion()) ?? '0.0.0',
    ingestIntake: true,
  };
}

/** The gateway key, the OTLP intake and forwarder, and the 404 for the rest; every other plugin off. */
async function keepIngestPluginsOnly(): Promise<void> {
  const registry = getPluginRegistry();
  for (const plugin of registry.getAll()) {
    const keep = plugin instanceof GatewayKeyPlugin || plugin instanceof OtlpPlugin || plugin instanceof NoUpstreamPlugin;
    await registry.setEnabled(plugin.id, keep);
  }
}

/** The gateway key, the local intake and the 404 for the rest; every other plugin off. */
async function keepLocalPluginsOnly(): Promise<void> {
  const registry = getPluginRegistry();
  for (const plugin of registry.getAll()) {
    const keep =
      plugin instanceof GatewayKeyPlugin || plugin instanceof LocalAnalyticsPlugin || plugin instanceof NoUpstreamPlugin;
    await registry.setEnabled(plugin.id, keep);
  }
}

const config: ProxyConfig = local ? await localProxyConfig() : ingest ? await ingestProxyConfig() : {
  targetApiUrl: targetUrl!,
  port,
  // Bind to 127.0.0.1 explicitly — Claude Desktop's gateway URL validator
  // accepts only HTTPS or http on the literal 127.0.0.1 loopback IP, and the
  // default 'localhost' bind on macOS lands on IPv6 ::1 only.
  host: '127.0.0.1',
  provider,
  profile,
  model,
  project,
  gatewayKey,
  authMethod,
  // The client a request with the shared key is served as; a named key names its own.
  clientType: defaultClientOf(await readConnectionRecord()),
  version: (await getCurrentCliVersion()) ?? '0.0.0',
  syncApiUrl,
  syncCodeMieUrl,
};

// Resolve proxy/PAC routing lazily per request. This keeps daemon startup
// independent of PAC availability and lets a running daemon recover with VPN.
installSystemProxyDispatcher();

if (local) await keepLocalPluginsOnly();
if (ingest) await keepIngestPluginsOnly();

let proxy = new CodeMieProxy(config);
let telemetryRuntime: DesktopTelemetryRuntime | undefined;
let watcher: ProxyWatcher | undefined;
// Set while the real proxy could not start for want of SSO credentials: this listener holds the port.
let awaitingLogin: AwaitingLoginListener | undefined;
let currentState: Record<string, unknown> = {};
/** The state writes in order: two at once would share the one tmp file. */
let stateWrites: Promise<void> = Promise.resolve();
/** Set once cleanup began: the state is never written again. */
let closing = false;

/** Merges `patch` (an undefined value removes its field) into the state file, after every earlier write. */
function persistState(patch: Record<string, unknown>): Promise<void> {
  const write = stateWrites.then(async () => {
    if (closing) return;
    currentState = { ...currentState, ...patch };
    // Per process: two daemons writing at once never rename each other's half-written file.
    const tmp = `${stateFile}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(currentState, null, 2), 'utf-8');
    await rename(tmp, stateFile!);
  });
  stateWrites = write.catch(() => undefined);
  return write;
}

/** Whether the state file names this process; an unreadable one does not. */
async function stateIsOwn(): Promise<boolean> {
  let state: unknown;
  try {
    state = JSON.parse(await readFile(stateFile!, 'utf-8'));
  } catch {
    return false;
  }
  return (state as { pid?: unknown } | null)?.pid === process.pid;
}

/** Removes the state file only while it names this process: a successor's state, or one unreadable, is left. */
async function unlinkOwnState(): Promise<void> {
  if (await stateIsOwn()) await unlink(stateFile!);
}

/** Marks the state unhealthy with `healthReason`, only while the state file names this process; a write that fails is logged. */
async function markNoListener(healthReason: string, unrecorded: string): Promise<void> {
  try {
    if (await stateIsOwn()) await persistState({ health: 'unhealthy', healthReason });
  } catch (writeError) {
    logger.warn(`[proxy-daemon] ${unrecorded}`, ...sanitizeLogArgs(createErrorContext(writeError)));
  }
}

/**
 * Marks the state unhealthy after an in-process restart that left no listener, so a stop on Windows does not take the
 * refused port for a dead daemon; with `listenerError` the reason names the sign-in listener's failure too.
 */
async function markRestartFailed(error: unknown, listenerError?: unknown): Promise<void> {
  const listener = listenerError === undefined ? '' : `; the sign-in listener failed: ${getErrorMessage(listenerError)}`;
  await markNoListener(`${RESTART_FAILED_PREFIX} ${getErrorMessage(error)}${listener}`, 'the failed restart was not recorded');
}

/**
 * Called by the awaiting-login listener for a request that carried the gateway key: records the
 * rejected login for analytics, starts the (locked, throttled) browser sign-in for the request's
 * origin and returns the 401 text. The full proxy does the same when the gateway answers an
 * expired-session redirect.
 */
async function promptSignIn(origin: SignInOrigin): Promise<string> {
  let outcome: DetachedLoginOutcome | undefined;
  try {
    await markAnalyticsAuthInvalid('proxy daemon holds the port without SSO credentials', config.targetApiUrl);
    outcome = await startDetachedSsoLogin(config.targetApiUrl, origin);
  } catch (error) {
    logger.warn(`[proxy-daemon] Starting the browser sign-in failed: ${getErrorMessage(error)}`);
  }
  return sessionExpiredMessage(outcome);
}

/**
 * Start the real proxy; with no SSO credentials, keep the port bound with a listener that answers
 * an actionable 401 and let the watcher swap the proxy in once the user has signed in.
 */
async function bringUp(): Promise<{ port: number; url: string }> {
  try {
    const started = await proxy.start();
    awaitingLogin = undefined;
    return started;
  } catch (error) {
    if (!(error instanceof AuthenticationError) || authMethod !== 'sso') {
      throw error;
    }
    logger.warn(`[proxy-daemon] ${error.message} Holding the port until credentials are available.`);
    awaitingLogin = await startAwaitingLoginListener({
      port: config.port,
      host: config.host as string,
      pinnedPort: config.pinnedPort,
      message: error.message,
      gatewayKey,
      onSignInRequest: promptSignIn,
    });
    return awaitingLogin;
  }
}

function healthPatch(): Record<string, unknown> {
  return awaitingLogin
    ? { health: 'unhealthy', healthReason: awaitingLogin.message }
    : { health: 'ok', healthReason: undefined, lastHealthyAt: new Date().toISOString() };
}

async function credentialsAvailable(): Promise<boolean> {
  // Any stored SSO login counts, cookies or a JWT — the resolver only returns a usable,
  // unexpired credential, so presence alone is the right check here.
  const auth = await resolveSSOAuth({
    provider: config.provider,
    baseUrl: config.targetApiUrl,
    codeMieUrl: config.syncCodeMieUrl,
  });
  return auth !== null;
}

async function cleanup(): Promise<void> {
  closing = true;
  watcher?.stop();
  try { await awaitingLogin?.stop(); } catch { /* ignore */ }
  try { await telemetryRuntime?.stop(); } catch { /* ignore */ }
  try { await proxy.stop(); } catch { /* ignore */ }
  await stateWrites;
  try { await unlinkOwnState(); } catch { /* ignore */ }
}

async function restartProxy(): Promise<void> {
  const heldListener = awaitingLogin;
  // The port refuses connections until the new listener binds: a stop on Windows meanwhile must not take it for a dead daemon.
  await markNoListener(RESTART_IN_PROGRESS_REASON, 'the restart in progress was not recorded');
  try {
    await awaitingLogin?.stop();
    awaitingLogin = undefined;
    await proxy.stop();
  } catch (error) {
    logger.warn(`[proxy-daemon] proxy.stop() during restart failed: ${getErrorMessage(error)}`);
  }
  // Pin to the port we already bound so Claude Desktop's URL stays valid.
  config.pinnedPort = true;
  proxy = new CodeMieProxy(config);
  let started: { port: number; url: string };
  try {
    started = await bringUp();
  } catch (error) {
    if (heldListener) {
      // A failed replacement must not discard the sign-in listener when the port is free.
      await proxy.stop().catch(stopError => {
        logger.warn(`[proxy-daemon] Cleanup after failed recovery: ${String(stopError)}`);
      });
      try {
        awaitingLogin = await startAwaitingLoginListener({
          port: config.port,
          host: config.host as string,
          pinnedPort: true,
          message: 'Proxy recovery failed after sign-in. Automatic recovery will retry on this port.',
          gatewayKey, // no sign-in prompt here: the user has just signed in
        });
      } catch (listenerError) {
        await markRestartFailed(error, listenerError);
        throw listenerError;
      }
      await persistState({ url: awaitingLogin.url, ...healthPatch() });
    } else {
      await markRestartFailed(error);
    }
    throw error;
  }
  await persistState({ url: started.url, ...healthPatch(), lastRecoveryAt: new Date().toISOString() });
}

process.on('SIGTERM', async () => { await cleanup(); process.exit(0); });
process.on('SIGINT',  async () => { await cleanup(); process.exit(0); });

/**
 * The no-upstream daemons' start (local, ingest): the proxy brought up on the requested port (a free one when it is busy), the state written
 * with no upstream, no project and no consent protocol, and a watcher that checks liveness alone.
 */
async function startLocal(daemonMode: 'local' | 'ingest'): Promise<void> {
  try {
    const { port: actualPort, url } = await proxy.start();
    config.port = actualPort;
    config.pinnedPort = true;
    await persistState({
      pid: process.pid,
      port: actualPort,
      url,
      profile: '',
      gatewayKey,
      mode: daemonMode,
      version: config.version,
      startedAt: daemonStartedAt(),
      ...healthPatch(),
    });
    watcher = new ProxyWatcher(
      { port: actualPort, gatewayKey, intervalMs: 30000, maxRestartAttempts: 3, deep: false },
      {
        restart: restartProxy,
        onHealthy: async () => {
          await persistState(healthPatch());
        },
        onGiveUp: async (reason) => {
          await persistState({ health: 'unhealthy', healthReason: reason });
        },
      }
    );
    watcher.start();
    logger.debug(`[proxy-daemon] Started the ${daemonMode} daemon on ${url}`);
  } catch (error) {
    process.stderr.write(`[proxy-daemon] Failed to start: ${(error as Error).message}\n`);
    process.exit(1);
  }
}

if (local || ingest) {
  await startLocal(local ? 'local' : 'ingest');
} else {
  // One resolver shared by the proxy's client attribution and the telemetry poll, so both
  // read and write the same attribution cache; on the config before the first proxy creates its plugins.
  const repositoryResolver = new DesktopRepositoryResolver();
  config.desktopRepositoryResolver = repositoryResolver;

  try {
    const { port: actualPort, url } = await bringUp();

    // Pin future restarts to the port we actually bound. The initial bind may
    // have fallen back to a random port if 4001 was busy; recovery must reuse
    // whatever URL was written to the Desktop config.
    config.port = actualPort;
    config.pinnedPort = true;

    // Takes Desktop's sessions only while Desktop's applied config points at this daemon's port and key; one being
    // collected is finished either way.
    const runtime = new DesktopTelemetryRuntime(
      new ClaudeDesktopTelemetryAdapter(),
      {
        clientType: CLAUDE_DESKTOP,
        targetApiUrl: config.targetApiUrl,
        provider: config.provider ?? 'ai-run-sso',
        version: config.version ?? '0.0.0',
        profile: config.profile,
        syncApiUrl: config.syncApiUrl,
        syncCodeMieUrl: config.syncCodeMieUrl,
        pollIntervalMs: config.telemetryPollIntervalMs ?? 10000,
        inactivityTimeoutMs: config.telemetryInactivityTimeoutMs ?? 300000,
        repositoryResolver,
        port: actualPort,
        gatewayKey,
        onDesktopConnectedChange: (desktopConnectedSince) => persistState({ desktopConnectedSince }),
      }
    );
    telemetryRuntime = runtime;
    config.triggerPoll = () => runtime.triggerPoll();

    await persistState({
      pid: process.pid,
      port: actualPort,
      url,
      profile,
      gatewayKey,
      targetUrl: config.targetApiUrl,
      provider: config.provider,
      project: config.project,
      ...(projectBinding ? { projectBinding } : {}),
      model,
      version: config.version,
      consentProtocol: DAEMON_CONSENT_PROTOCOL,
      // Status and doctor name this window: the daemon's own env sets it, not the env of the shell that asks.
      heldRetentionMs: heldRetentionMs(),
      // The default client, for an older CLI that reads the state; nothing in this one reads it.
      clientType: config.clientType,
      syncApiUrl: config.syncApiUrl,
      syncCodeMieUrl: config.syncCodeMieUrl,
      startedAt: daemonStartedAt(),
      ...healthPatch(),
    });

    // After the state write: `spawnDaemon` reads the daemon as up while the runtime's first poll still runs.
    await runtime.start();

    // Background self-healing watcher: deep-checks every 30s, restarts in-process
    // on the same pinned port, gives up (records unhealthy) after 3 failures or
    // on an unrecoverable expired session.
    watcher = new ProxyWatcher(
      { port: actualPort, gatewayKey, intervalMs: 30000, maxRestartAttempts: 3 },
      {
        restart: restartProxy,
        onHealthy: async () => {
          await persistState({
            health: 'ok',
            healthReason: undefined,
            lastHealthyAt: new Date().toISOString(),
          });
        },
        onGiveUp: async (reason) => {
          await persistState({ health: 'unhealthy', healthReason: awaitingLogin?.message ?? reason });
        },
        // Signed in again while the port was held: bring the real proxy back on it.
        onUnauthorized: authMethod === 'sso' ? async () => {
          if (awaitingLogin && await credentialsAvailable()) {
            await restartProxy();
          }
        } : undefined,
        // While the listener holds the port a deep check would start a browser sign-in on every tick.
        isAwaitingLogin: () => awaitingLogin !== undefined,
      }
    );
    watcher.start();

    logger.debug(`[proxy-daemon] Started on ${url} (profile: ${profile})`);
  } catch (error) {
    process.stderr.write(`[proxy-daemon] Failed to start: ${(error as Error).message}\n`);
    process.exit(1);
  }
}
