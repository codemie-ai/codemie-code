/**
 * A project replacing the local folder: what `proxy connect` and `proxy start | restart --profile` show and ask on a
 * machine whose background record is the local folder, and the replacement itself, run under the daemon lock.
 */
import { rm } from 'node:fs/promises';
import { resolveMarkers } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder.js';
import { localSpoolRoot } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/analytics-folder-paths.js';
import { ConfigurationError } from '@/utils/errors.js';
import { renderHint } from '@/utils/hint.js';
import { isNonInteractiveEnvironment } from '@/utils/interactive.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import { confirmNo } from '@/cli/commands/shared/analytics-collection/local-install.js';
import {
  readBackgroundChoice,
  writeStoredDestination,
  type IngestDestination,
  type StoredDestination,
} from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import { withLocalSpool } from '@/cli/commands/shared/analytics-collection/local-spool.js';
import { checkProjectAccess, destinationOfProfile, type LoadedProfileConfig } from './connect-destination.js';
import { readState, stopDaemon } from './daemon-manager.js';

/** Whether the machine's background record is the local folder. */
export async function isLocalFolderMachine(): Promise<boolean> {
  return (await readBackgroundChoice()).kind === 'local-folder';
}

/** Whether the machine's background record is a credential-less ingest URL. */
export async function isIngestMachine(): Promise<boolean> {
  return (await readBackgroundChoice()).kind === 'ingest';
}

/** The stored credential-less ingest record, or `null` when the machine is not in ingest mode. */
export async function readIngestDestination(): Promise<IngestDestination | null> {
  const choice = await readBackgroundChoice();
  return choice.kind === 'ingest' ? choice.value : null;
}

/**
 * Shows that the project replaces the credential-less ingest destination and asks (`y/N`); `--yes` answers yes.
 * With no terminal and no `--yes` throws a `ConfigurationError`: nothing changes.
 */
export async function confirmIngestReplacement(
  ingestUrl: string,
  destination: Omit<StoredDestination, 'savedAt'>,
  yes: boolean,
  command: string
): Promise<boolean> {
  const line =
    `Project \`${sanitizeDisplayText(destination.project)}\` (\`${sanitizeDisplayText(destination.environmentUrl)}\`) replaces ` +
    `the credential-less ingest destination (\`${sanitizeDisplayText(ingestUrl)}\`).`;
  if (!yes && isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      `${line}\nReplacing the ingest destination needs confirmation, but no interactive terminal is available. Nothing was changed.\n` +
        renderHint({ reason: 'Confirm it with --yes', command: `${command} --yes` })
    );
  }
  console.log(line);
  if (yes) return true;
  if (await confirmNo('Replace the ingest destination with this project?')) return true;
  console.log('The ingest destination was not replaced. Nothing was changed.');
  return false;
}

/**
 * Replaces an ingest destination under the same daemon lock as starting the profile daemon, so no hook can run
 * between daemon start and destination write and replace the profile daemon with an ingest one.
 */
export async function replaceIngestDestination<T>(
  destination: Omit<StoredDestination, 'savedAt'>,
  start: () => Promise<T>
): Promise<T> {
  if ((await readState())?.mode === 'ingest') await stopDaemon();
  const pidBefore = (await readState())?.pid;
  const started = await start();
  try {
    await writeStoredDestination(destination);
  } catch (error) {
    if (pidBefore === undefined || (await readState())?.pid !== pidBefore) {
      try {
        await stopDaemon();
      } catch (stopError) {
        logger.debug('[proxy] stopping the started daemon failed', ...sanitizeLogArgs(stopError));
      }
    }
    throw error;
  }
  return started;
}

/**
 * A profile daemon is refused on a machine whose background record is an ingest URL: it would send as the ingest
 * sender until the next hook replaced it. `proxy connect` replaces the ingest record; `start | restart --profile` does not.
 * @throws {ConfigurationError} when the record is an ingest one
 */
export async function refuseProfileOverIngest(command: string): Promise<void> {
  if ((await readBackgroundChoice()).kind !== 'ingest') return;
  throw new ConfigurationError(
    `This machine collects through an ingest URL (credential-less connect), which \`${command}\` does not replace. ` +
      'Run `codemie proxy connect` to switch to a CodeMie login. Nothing was changed.'
  );
}

/**
 * Shows that the project replaces the local folder and asks (`y/N`); `--yes` answers yes. With no terminal and no
 * `--yes` it throws a `ConfigurationError`: nothing changes. Answers whether to go on.
 */
export async function confirmLocalReplacement(
  destination: Omit<StoredDestination, 'savedAt'>,
  yes: boolean,
  command: string
): Promise<boolean> {
  const line =
    `Project \`${sanitizeDisplayText(destination.project)}\` (\`${sanitizeDisplayText(destination.environmentUrl)}\`) replaces ` +
    'the local folder. Sessions already stored are still delivered by the daily job; what the local proxy has not ' +
    'stored yet is dropped.';
  if (!yes && isNonInteractiveEnvironment()) {
    throw new ConfigurationError(
      `${line}\nReplacing the local folder needs confirmation, but no interactive terminal is available. Nothing was changed.\n` +
        renderHint({ reason: 'Confirm it with --yes', command: `${command} --yes` })
    );
  }
  console.log(line);
  if (yes) return true;
  if (await confirmNo('Replace the local folder with this project?')) return true;
  console.log('The local folder was not replaced. Nothing was changed.');
  return false;
}

/**
 * The replacement, called under the daemon lock: the local daemon stopped, `start` run, the project record written,
 * then the half-done moves settled (a session cut short in its move is delivered by the next daily job) and the local
 * spool removed. A start that fails leaves the local-folder record and every marker, so the next sweep of the local
 * daemon finishes the move; a record that cannot be written rethrows its error, the local-folder record and the spool
 * kept, after stopping the daemon only when `start` started it (a daemon it found running and kept is left running).
 * Once the record is written the replacement is made: a failure of the settling or of the spool removal is warned of.
 * @throws {ToolExecutionError} when the pid on Windows cannot be proven to be the proxy daemon
 */
export async function replaceLocalFolder<T>(destination: Omit<StoredDestination, 'savedAt'>, start: () => Promise<T>): Promise<T> {
  if ((await readState())?.mode === 'local') await stopDaemon();
  const pidBefore = (await readState())?.pid;
  const started = await start();
  try {
    await writeStoredDestination(destination);
  } catch (error) {
    if (pidBefore === undefined || (await readState())?.pid !== pidBefore) {
      try {
        await stopDaemon();
      } catch (stopError) {
        logger.debug('[proxy] stopping the started daemon failed', ...sanitizeLogArgs(stopError));
      }
    }
    throw error;
  }
  try {
    await withLocalSpool(resolveMarkers);
    await rm(localSpoolRoot(), { recursive: true, force: true });
  } catch (error) {
    logger.warn('[proxy] the local spool was not cleaned after the local folder was replaced', ...sanitizeLogArgs(error));
  }
  return started;
}

/**
 * The project record of `config`, built and checked before the question (no project, no verified login or no access
 * stops the command before anything changes), then the question: the record's value on yes, `null` on no.
 */
export async function projectReplacingLocalFolder(
  config: LoadedProfileConfig,
  yes: boolean,
  command: string
): Promise<Omit<StoredDestination, 'savedAt'> | null> {
  const { destination, credentials } = await destinationOfProfile(config);
  await checkProjectAccess(destination, credentials);
  return (await confirmLocalReplacement(destination, yes, command)) ? destination : null;
}
