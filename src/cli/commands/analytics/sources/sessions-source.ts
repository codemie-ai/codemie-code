import { MetricsDataLoader } from '../data-loader.js';
import { logger } from '../../../../utils/logger.js';
import type { AnalyticsSource, SourceLoadOptions, SourceResult } from './types.js';
import type { TicketConfigFlags } from '../ticket-config.js';

/**
 * Local-session source: ~/.codemie tracked sessions merged with discovered native agent
 * logs (plain `claude` etc.). Cost is omitted here and derived by the cost-enricher only
 * when a report is requested, matching the original analytics behavior.
 */
export class SessionsSource implements AnalyticsSource {
  /** `ticketFlags`: the `--ticket-*` CLI flags; env vars and the settings file are read at load time. */
  constructor(private readonly ticketFlags?: TicketConfigFlags) {}

  async load(opts: SourceLoadOptions): Promise<SourceResult> {
    const loader = new MetricsDataLoader();
    const rawSessions = loader.loadSessions(opts.filter);

    // Discover native agent logs (not tracked by CodeMie) and merge so analytics reflect
    // ALL usage. Deduped against tracked logs inside the loader.
    try {
      const { loadNativeSessions } = await import('../native-loader.js');
      // The loader applies `keep` as it reads, so a dropped session's parsed log is freed at once.
      const natives = await loadNativeSessions(opts.filter, undefined, {
        includeExternal: Boolean(opts.includeExternal),
        keep: (s) =>
          loader.sessionMatchesFilter(s, opts.filter) &&
          (opts.includeExternal || s.startEvent?.data.provider !== 'native-external'),
      });
      rawSessions.push(...natives);
    } catch (error) {
      logger.debug('Native session discovery failed (continuing with tracked sessions):', error);
    }
    try {
      const { enrichSessionEvidence } = await import('./evidence-enricher.js');
      const { loadTicketKeyConfig } = await import('../ticket-config.js');
      const ticketConfig = await loadTicketKeyConfig(this.ticketFlags, (message) => logger.warn(`[analytics] ${message}`));
      await enrichSessionEvidence(rawSessions, undefined, ticketConfig);
    } catch (error) {
      logger.debug('Evidence enrichment failed (continuing without evidence):', error);
    }
    return { rawSessions };
  }
}
