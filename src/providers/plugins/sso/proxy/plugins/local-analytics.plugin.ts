/**
 * The analytics intake of the local daemon: hook batches and OTLP exports land in the local spool, with no project
 * rule, no stamp and nothing sent; at the start and every sweep interval a Copilot CLI session whose end hook never
 * came gets the end its transcript holds, then the sessions past their grace move into the analytics folder. What the
 * team lead's `--include-external` leaves out (the rule the daemon's entry hands in through the proxy config) is
 * accepted and not written.
 */
import type { IncomingMessage, ServerResponse } from 'http';
import type { PluginContext, ProxyPlugin, ProxyInterceptor } from './types.js';
import type { ProxyContext } from '../proxy-types.js';
import type { ProxyHTTPClient } from '../proxy-http-client.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { ConfigurationError, getErrorMessage } from '@/utils/errors.js';
import { createOtlpIntake } from './otlp-intake.js';
import { listSessionIds, useSpoolRoot } from './otlp-spool/spool-paths.js';
import { localSpoolRoot } from './otlp-spool/analytics-folder-paths.js';
import { readFolderHookRecords, sweepToFolder } from './otlp-spool/analytics-folder.js';
import { markSessionEnded } from './otlp-spool/session-status.js';
import {
  SESSION_END_TYPE,
  lateSessionEndSkip,
  recoverMissingSessionEnds,
  repeatedRunEnd,
  scheduleCopilotUsageEnrichment,
} from './otlp-spool/copilot-usage-enrichment.js';
import { sweepIntervalMs } from './otlp-spool/spool-config.js';

/** How long a stop waits for the sweep under way: less than the 5 s a stopping daemon is given before it is killed. */
const SHUTDOWN_SWEEP_WAIT_MS = 3_000;

class LocalAnalyticsInterceptor implements ProxyInterceptor {
  name = 'local-analytics';

  private sweepHandle?: NodeJS.Timeout;
  private sweeping?: Promise<void>;
  /** The hook batches that were accepted and not written: they get no after-write step. */
  private readonly notWritten = new WeakSet<object>();
  /** The late ends not written whose run holds no final summary: the end their usage pass reads the shutdown after. */
  private readonly lateEndPasses = new WeakMap<object, Record<string, unknown>>();
  private readonly intake;

  constructor(admits: () => Promise<boolean>) {
    this.intake = createOtlpIntake({
      projectNamesOf: () => undefined,
      // Under the session lock: the lead's rule first, then a late end hook of a Copilot CLI session whose run already
      // holds an end — a hook end or one the sweep recovered — in the spool or, once the session has moved, in the
      // analytics folder.
      skipHooksWrite: (sessionId, agentName, batchEvents) => async () => {
        const folder = () => readFolderHookRecords(sessionId);
        let skip = !(await admits());
        if (!skip) {
          const repeated = await repeatedRunEnd(agentName, sessionId, batchEvents, folder);
          if (repeated && !repeated.summarized) this.lateEndPasses.set(batchEvents, repeated.end);
          skip = repeated !== undefined || ((await lateSessionEndSkip(agentName, sessionId, batchEvents, folder)?.()) ?? false);
        }
        if (skip) this.notWritten.add(batchEvents);
        return skip;
      },
      afterHooksWrite: async (sessionId, agentName, batchEvents) => {
        if (this.notWritten.has(batchEvents)) {
          // A late end not written still gets the run's final summary when none is held: the pass reads the shutdown
          // that follows the run's first end, under the identity of the late end, and finds an earlier pass's summary.
          const heldEnd = this.lateEndPasses.get(batchEvents);
          if (heldEnd) {
            scheduleCopilotUsageEnrichment(agentName, [{ ...batchEvents[0], timestamp: heldEnd['timestamp'] }], () => readFolderHookRecords(sessionId));
          }
          return;
        }
        // Copilot writes its token rollup only after the sessionEnd hook exits: read it from here.
        scheduleCopilotUsageEnrichment(agentName, batchEvents, () => readFolderHookRecords(sessionId));
        // Nothing is forwarded here, so the end of a session is marked when its hook is written.
        if (batchEvents.some((event) => event?.['type'] === SESSION_END_TYPE)) await markSessionEnded(sessionId);
      },
      // Nothing is stamped here, so a stamp loss an earlier CLI's hook reports is answered and written nowhere.
      recordStampLoss: async () => undefined,
      skipOtlpWrite: async () => !(await admits()),
      // One export of a process that changed its session id holds records of both sessions; each goes to its own file.
      splitJsonBySession: true,
    });
  }

  async onProxyStart(): Promise<void> {
    useSpoolRoot(localSpoolRoot());
    // A session that ended, or a move left half-done, while no proxy ran is taken now, not an interval later.
    this.sweep();
    this.sweepHandle = setInterval(() => this.sweep(), sweepIntervalMs());
  }

  async onProxyStop(): Promise<void> {
    if (this.sweepHandle) clearInterval(this.sweepHandle);
    this.sweepHandle = undefined;
    // A stop waits for the sweep under way, bounded: a move it cuts short is resumed from its marker by the next sweep.
    let waitTimeout: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        this.sweeping,
        new Promise((resolve) => {
          waitTimeout = setTimeout(resolve, SHUTDOWN_SWEEP_WAIT_MS);
        }),
      ]);
    } finally {
      clearTimeout(waitTimeout);
    }
  }

  /** One sweep at a time: a tick that comes while one runs is dropped. */
  private sweep(): void {
    this.sweeping ??= this.runSweep().finally(() => {
      this.sweeping = undefined;
    });
  }

  private async runSweep(): Promise<void> {
    try {
      await recoverMissingSessionEnds(await listSessionIds(), undefined, readFolderHookRecords);
      await sweepToFolder();
    } catch (err) {
      logger.warn('[local-analytics] sweep error', ...sanitizeLogArgs({ err: getErrorMessage(err) }));
    }
  }

  async handleRequest(
    ctx: ProxyContext,
    _req: IncomingMessage,
    res: ServerResponse,
    _httpClient: ProxyHTTPClient
  ): Promise<boolean> {
    const { method, url } = ctx;
    if (method !== 'POST') return false;
    if (url === '/v1/analytics/hooks') return this.intake.handleHooks(ctx, res);
    if (url === '/v1/analytics/otlp/v1/logs') return this.intake.handleOtlp(ctx, res, 'logs');
    if (url === '/v1/analytics/otlp/v1/metrics') return this.intake.handleOtlp(ctx, res, 'metrics');
    if (url === '/v1/analytics/otlp/v1/traces') return this.intake.handleOtlp(ctx, res, 'traces');
    return false;
  }
}

export class LocalAnalyticsPlugin implements ProxyPlugin {
  id = '@codemie/local-analytics';
  name = 'Local Analytics';
  version = '1.0.0';
  priority = 10;

  createInterceptor(context: PluginContext): ProxyInterceptor {
    const admits = context.config.localAnalyticsAdmits;
    if (!admits) throw new ConfigurationError('The local analytics intake needs the include-external rule in the proxy config');
    return new LocalAnalyticsInterceptor(admits);
  }
}
