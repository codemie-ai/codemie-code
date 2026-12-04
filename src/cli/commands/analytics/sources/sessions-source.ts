import { MetricsDataLoader, type RawSessionData } from '../data-loader.js';
import { SessionGitResolver, isHeadLiteral } from '../../../../utils/session-git-resolver.js';
import { logger } from '../../../../utils/logger.js';
import type { AnalyticsSource, SourceLoadOptions, SourceResult } from './types.js';

/**
 * Replace "HEAD" delta branches (in memory only) with the recorded working directory's real branch,
 * or none. The directory is the recorded one, used as-is: no repo walk, project unchanged.
 */
async function resolveHeadBranches(sessions: RawSessionData[]): Promise<void> {
  const needing = sessions.filter((s) => s.deltas.some((d) => isHeadLiteral(d.gitBranch)));
  if (needing.length === 0) return;
  const dirOf = (s: RawSessionData): string | undefined => s.startEvent?.data.workingDirectory;
  const resolver = new SessionGitResolver();
  try {
    await resolver.prepare(needing.map((s) => ({ dir: dirOf(s), bound: dirOf(s) })));
  } catch (error) {
    logger.debug('Branch resolution failed (continuing with recorded values):', error);
  }
  for (const s of needing) {
    const branch = resolver.get(dirOf(s), dirOf(s))?.branch;
    for (const d of s.deltas) {
      if (isHeadLiteral(d.gitBranch)) d.gitBranch = branch;
    }
  }
}

/**
 * Local-session source: ~/.codemie tracked sessions merged with discovered native agent
 * logs (plain `claude` etc.). Cost is omitted here and derived by the cost-enricher only
 * when a report is requested, matching the original analytics behavior.
 */
export class SessionsSource implements AnalyticsSource {
  async load(opts: SourceLoadOptions): Promise<SourceResult> {
    const loader = new MetricsDataLoader();
    // The branch filter is applied after "HEAD" deltas are replaced, so it matches resolved values.
    const { branch: _branch, ...filterWithoutBranch } = opts.filter;
    const tracked = loader.loadSessions(filterWithoutBranch);
    await resolveHeadBranches(tracked);
    const rawSessions = tracked.filter((s) => loader.sessionMatchesFilter(s, opts.filter));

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
    return { rawSessions };
  }
}
