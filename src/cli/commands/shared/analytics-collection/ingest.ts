/**
 * The collection of a machine whose background destination is an ingest URL (the credential-less connect): no CodeMie
 * login; hooks spool through the ingest proxy daemon, whose forwarder sends to the URL the record names.
 */
import { rm } from 'node:fs/promises';
import { IngestPolicy } from './ingest-policy.js';
import { ingestHeaderNames } from './ingest-headers.js';
import { readBackgroundChoice, storedDestinationPath, type IngestDestination } from './stored-destination.js';
import type { AnalyticsIntake } from './destination.js';
import type { AnalyticsCollection, CollectionDoctorSection } from './types.js';

/** Whether `collection` is the ingest one, as `backgroundCollection()` answers it. */
export function isIngestCollection(collection: AnalyticsCollection): boolean {
  return collection.kind === 'ingest';
}

/** The ingest daemon's intake, from its state; `null` when the state is not an ingest daemon's. */
async function ingestIntake(): Promise<AnalyticsIntake | null> {
  const { readState } = await import('../../proxy/daemon-manager.js');
  const state = await readState();
  return state?.mode === 'ingest' ? { url: state.url, key: state.gatewayKey } : null;
}

/** The record's ingest destination, read anew; `null` when the record is not an ingest one. */
async function recordedIngest(): Promise<IngestDestination | null> {
  const choice = await readBackgroundChoice();
  return choice.kind === 'ingest' ? choice.value : null;
}

/** The rows the status and the doctor print: the ingest URL, the project, the consent and the owner mode. */
function ingestLines(value: IngestDestination): string[] {
  const names = ingestHeaderNames(value.ingestHeaders);
  return [
    `Ingest URL:             ${value.ingestUrl}`,
    `Project:                ${value.project ?? 'none: nothing will be sent'}`,
    `Consent:                ${value.consent ?? 'not asked'}`,
    `Owner:                  ${value.receiverAssignsOwner ? 'assigned by the receiver' : 'not assigned by the receiver'}`,
    ...(names.length > 0 ? [`Headers:                ${names.join(', ')} (values not shown)`] : []),
    ...(value.flushIntervalSeconds !== undefined ? [`Flush interval:         ${value.flushIntervalSeconds}s`] : []),
  ];
}

/**
 * The ingest daemon stopped and the ingest record removed; answers whether either was there. A record of another kind
 * is left as it is.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function removeIngestLeftovers(): Promise<boolean> {
  const { readState } = await import('../../proxy/daemon-manager.js');
  const { stopIngestDaemon } = await import('../../proxy/ingest-daemon.js');
  const ingest = (await readBackgroundChoice()).kind === 'ingest';
  const running = (await readState())?.mode === 'ingest';
  await stopIngestDaemon();
  if (ingest) await rm(storedDestinationPath(), { force: true });
  return ingest || running;
}

/**
 * The teardown of the ingest collection (`sync uninstall`, `proxy disconnect`): Claude Code's CodeMie entries removed,
 * the command's own removal, then the ingest daemon stopped and the record removed.
 */
async function ingestTeardown(removeInstall: () => Promise<void>): Promise<boolean> {
  const { removeClaudeCodeOtlpConfig } = await import('../../proxy/connectors/claude-code-otlp.js');
  const removed = await removeClaudeCodeOtlpConfig();
  await removeInstall();
  return (await removeIngestLeftovers()) || removed.removed;
}

/** The ingest collection. */
export function ingestCollection(): AnalyticsCollection {
  return {
    kind: 'ingest',
    hookPolicy: () => new IngestPolicy(),
    destination: async () => null,
    noProjectDestination: 'The background destination is an ingest URL: the background proxy sends nothing to a CodeMie project.',
    launcher: async () => (await import('../../proxy/ingest-daemon.js')).ensureIngestOtlpProxy(),
    intake: ingestIntake,
    statusLines: async () => {
      const value = await recordedIngest();
      return value === null ? [] : ['Mode: ingest — sends to the ingest URL with no CodeMie login', ...ingestLines(value).map((line) => `  ${line}`)];
    },
    doctorSections: async (): Promise<CollectionDoctorSection[]> => {
      const value = await recordedIngest();
      if (value === null) return [];
      return [{
        title: 'Ingest destination',
        rows: [
          { status: 'info', message: `Ingest URL: ${value.ingestUrl}` },
          value.project === undefined
            ? { status: 'warn', message: 'Project: none: nothing will be sent', hint: 'Run `codemie proxy connect --claude-otlp --credential-less` again with a project.' }
            : { status: 'ok', message: `Project: ${value.project}` },
          { status: 'info', message: `Consent: ${value.consent ?? 'not asked'}` },
          { status: 'info', message: `Owner: ${value.receiverAssignsOwner ? 'assigned by the receiver' : 'not assigned by the receiver'}` },
          ...(ingestHeaderNames(value.ingestHeaders).length > 0
            ? [{ status: 'info' as const, message: `Headers: ${ingestHeaderNames(value.ingestHeaders).join(', ')} (values not shown)` }]
            : []),
          ...(value.flushIntervalSeconds !== undefined
            ? [{ status: 'info' as const, message: `Flush interval: ${value.flushIntervalSeconds}s` }]
            : []),
        ],
      }];
    },
    teardown: ingestTeardown,
    daemon: {
      async start(opts) {
        const { DEFAULT_DAEMON_PORT } = await import('../../proxy/connect-orchestrator.js');
        const { parsePortOption } = await import('../../proxy/start.js');
        const { startIngestDaemon } = await import('../../proxy/ingest-daemon.js');
        const port = opts.port ? parsePortOption(opts.port, DEFAULT_DAEMON_PORT) : undefined;
        console.log(`The ingest analytics proxy is running on ${(await startIngestDaemon(port)).url}.`);
      },
      async restart() {
        const { restartIngestDaemon } = await import('../../proxy/ingest-daemon.js');
        console.log(`The ingest analytics proxy is running on ${(await restartIngestDaemon()).url}.`);
      },
    },
  };
}
