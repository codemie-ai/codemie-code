/**
 * The collection of a machine with a CodeMie backend: hooks spool through the proxy daemon, which sends to CodeMie;
 * the daily sync delivers the JSON report and, on a machine with an old analytics folder, its OTLP files.
 */
import { BackendPolicy } from '@/agents/core/collection-policy.js';
import { resolveSchedulerName } from '../../analytics/sync/scheduler/index.js';
import { backendDoctorPlan } from '../../proxy/doctor/backend-plan.js';
import { ensureOtlpProxy } from '../../proxy/otlp-cold-start.js';
import { restartProxy } from '../../proxy/restart.js';
import { startProxy } from '../../proxy/start.js';
import { backgroundDestination } from './destination.js';
import { FolderReportSource } from './export-source.js';
import type { AnalyticsCollection, ConnectLeave } from './types.js';

/** A connect that left nothing: nothing to finish, nothing to restore. */
export const NO_CONNECT_LEAVE: ConnectLeave = {
  finish: async () => undefined,
  restore: async () => undefined,
};

/**
 * The backend mode's collection: hooks under `BackendPolicy`, the OTLP proxy as the launcher, the folder and the report as the
 * export source, no install steps and no removal of its own, the job of the install's own command, the uninstall of
 * the saved or default job name, nothing to leave before a connect, and the proxy's own doctor, start and restart.
 */
export function backendCollection(): AnalyticsCollection {
  return {
    hookPolicy: () => new BackendPolicy(),
    destination: backgroundDestination,
    launcher: ensureOtlpProxy,
    exportSource: () => new FolderReportSource(),
    install: {
      steps: () => [],
      jobCommand: async (cmd) => cmd,
      settingsExtras: () => ({}),
      conclude: () => ({ summary: [] }),
    },
    uninstall: {
      jobNames: async (settings) => [{ name: resolveSchedulerName(settings ?? {}, process.platform), seen: false }],
      summary: ({ jobs, settings }) => (jobs.length > 0 || settings ? ['  The OS job and the sync settings were removed.'] : []),
    },
    teardown: async (removeInstall) => {
      await removeInstall();
      return false;
    },
    statusLines: () => [],
    doctor: backendDoctorPlan,
    guardProxyCommand: () => undefined,
    beforeConnect: async () => NO_CONNECT_LEAVE,
    daemon: { start: startProxy, restart: restartProxy },
  };
}
