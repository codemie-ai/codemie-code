import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import type { CodeMieClient, HostedApplicationCapabilities } from 'codemie-sdk';
import { getSdkClient, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { appLink, hostedErrorContext } from '@/cli/commands/sdk/services/hosted-apps.js';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import {
  buildArtifact,
  checkDeployInput,
  DeployInputRefusedError,
  readDeployInput,
  type DeployInput,
} from './deploy-input.js';
import {
  describeDeployFailure,
  describeFailure,
  redeployHint,
  runUpload,
  settleVersion,
  type DeployDeps,
  type SettleOutcome,
  type UploadOutcome,
} from './deploy-flow.js';
import { handleHostedError } from './errors.js';
import { scanOtherSites, type OtherSite } from './external-loads.js';
import { trapDeploySignals } from './interrupt.js';

const HOSTED_CMD = 'codemie sdk hosted-apps';
const CMD = `${HOSTED_CMD} deploy`;
const CANCEL_CMD = `${HOSTED_CMD} cancel`;
const DEFAULT_TIMEOUT_SECONDS = 1200;
/** Seconds between tries of complete while the platform asks to wait for a running check. */
const POLL_SECONDS = 5;
const EXIT_INTERRUPTED = 130;

/** The options of `deploy`, as Commander parses them. */
export interface DeployOptions {
  app?: string;
  name?: string;
  description?: string;
  project?: string;
  version?: string;
  siteRoot?: string;
  entry?: string;
  spa?: boolean;
  activate?: boolean;
  timeout?: string;
  dryRun?: boolean;
  json?: boolean;
}

/** What the checks and the scan found for one input. */
export interface DeployChecks {
  input: DeployInput;
  otherSites: OtherSite[];
  /** The capabilities read for the limits; deploy's ending takes the link origin from them. */
  capabilities: HostedApplicationCapabilities;
}

/** Refuse option combinations before any request or read. */
export function validateDeployOptions(argPath: string | undefined, opts: DeployOptions): void {
  if (argPath !== undefined && opts.version) {
    throw new ConfigurationError('Pass either <path> or --version, not both: --version configures an existing version.');
  }
  if (argPath === undefined && !opts.version) {
    throw new ConfigurationError(`A path is required, unless --version configures an existing version. Usage: ${CMD} <path>`);
  }
  if (opts.version && !opts.app) {
    throw new ConfigurationError('--version needs --app: name the app the version belongs to.');
  }
  if (opts.version && ((opts.siteRoot === undefined) !== (opts.entry === undefined) || (opts.spa && opts.siteRoot === undefined))) {
    throw new ConfigurationError(
      'With --version, pass --site-root and --entry together (and --spa only with them) to configure the version, or none of them to wait for it.',
    );
  }
  if (opts.timeout !== undefined && !(/^\d+$/.test(opts.timeout) && Number(opts.timeout) > 0)) {
    throw new ConfigurationError('--timeout must be a whole number of seconds above zero.');
  }
  if (!opts.app && !opts.dryRun) {
    const missing = (['name', 'description', 'project'] as const).filter((key) => !opts[key]);
    if (missing.length > 0) {
      throw new ConfigurationError(
        `A new app needs ${missing.map((key) => `--${key}`).join(', ')}. Pass them, or use --app to add a version to an existing app.`,
      );
    }
  }
}

/** Read the input, check it against the limits (packing a folder first), and scan it for other sites. */
export async function checkAndScan(
  client: CodeMieClient,
  argPath: string,
  cwd: string,
): Promise<DeployChecks> {
  const capabilities = await client.hostedApplications.capabilities();
  const { limits } = capabilities;
  const input = await readDeployInput(argPath, cwd, limits);
  let refusals = checkDeployInput(input, limits);
  if (refusals.length === 0 && input.kind === 'folder') {
    await buildArtifact(input);
    refusals = checkDeployInput(input, limits);
  }
  if (refusals.length > 0) {
    throw new DeployInputRefusedError(refusals);
  }
  return { input, otherSites: await scanOtherSites(input), capabilities };
}

interface DeployIds {
  app_id?: string;
  version_id?: string;
}

/** What the ending of a deploy reports with. */
interface DeployEnding {
  ids: DeployIds;
  /** Absent on --version, which reads no input. */
  checks?: DeployChecks;
  capabilities: HostedApplicationCapabilities;
  json: boolean;
  timeoutSec: number;
}

/** The final --json document: both ids on every outcome, null when one does not exist. */
function finalDocument(
  status: string,
  ids: DeployIds,
  checks: DeployChecks | undefined,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    status,
    app_id: ids.app_id ?? null,
    version_id: ids.version_id ?? null,
    ...extra,
    other_sites: checks?.otherSites ?? [],
    links: checks?.input.links ?? [],
  };
}

/** The next commands for a version that is kept: check it, then make it live. */
function keptVersionLines(appId: string, versionId: string): string[] {
  return [
    `Check it with: ${HOSTED_CMD} get ${appId} --version ${versionId}`,
    `Make it live once it passes with: ${HOSTED_CMD} activate ${appId} ${versionId}`,
  ];
}

function listOrNone(items: string[]): string {
  return items.length > 0 ? items.join(', ') : 'none';
}

/** Report an upload that did not reach the wait; returns the exit code. The steps logged their failures already. */
function reportOutcome(
  outcome: Exclude<UploadOutcome, { status: 'queued' }>,
  ids: DeployIds,
  checks: DeployChecks,
  json: boolean,
): number {
  if (json) {
    const error = outcome.status === 'failed' ? { error: outcome.failureText ?? describeFailure(outcome.error, outcome.appId) } : {};
    outputJson(finalDocument(outcome.status, ids, checks, { canceled: outcome.canceled, ...error }));
  }
  return outcome.status === 'interrupted' ? EXIT_INTERRUPTED : 1;
}

/** Report how the version settled; returns the exit code. Under --json only the final document goes to stdout. */
function reportSettled(outcome: SettleOutcome, end: DeployEnding): number {
  const { appId, versionId } = outcome;
  const which = `Version ${versionId} of app ${appId}`;
  const info = (line: string): void => (end.json ? console.error(line) : console.log(line));
  const finish = (code: number, extra: Record<string, unknown> = {}): number => {
    if (end.json) outputJson(finalDocument(outcome.status, end.ids, end.checks, extra));
    return code;
  };

  switch (outcome.status) {
    case 'accepted': {
      if (!outcome.activated) {
        info(chalk.green(`${which} passed the checks and is not live yet.`));
        info(`Make it live with: ${HOSTED_CMD} activate ${appId} ${versionId}`);
        return finish(0, { activated: false, link: null });
      }
      const link = appLink(end.capabilities, appId);
      info(chalk.green(`${which} is live.`));
      if (link) info(`Open it at: ${link}`);
      return finish(0, { activated: true, link });
    }
    case 'failed':
    case 'rejected': {
      const verdict = outcome.status === 'failed' ? 'failed the checks' : 'was rejected by the checks';
      console.error(chalk.red(`${which} ${verdict}${outcome.reasons.length > 0 ? ':' : '.'}`));
      for (const reason of outcome.reasons) console.error(chalk.red(`  - ${reason}`));
      console.error(`See the report with: ${HOSTED_CMD} get ${appId} --version ${versionId}`);
      return finish(1, { reasons: outcome.reasons });
    }
    case 'awaiting_configuration':
      console.error(chalk.yellow(`${which} needs a site root and an entry page.`));
      console.error(`Site roots found: ${listOrNone(outcome.roots)}`);
      console.error(`Entry pages found: ${listOrNone(outcome.entries)}`);
      console.error(
        `Choose them with: ${CMD} --app ${appId} --version ${versionId} --site-root <dir> --entry <file> [--spa]`,
      );
      return finish(1, { roots: outcome.roots, entries: outcome.entries });
    case 'canceled':
      console.error(chalk.red(`${which} was canceled, so it will not go live.`));
      return finish(1);
    case 'timeout':
      console.error(chalk.yellow(`${which} was not checked within ${end.timeoutSec} s. It is kept.`));
      for (const line of keptVersionLines(appId, versionId)) console.error(line);
      return finish(1);
    case 'interrupted':
      console.error(`Interrupted. ${which} is kept.`);
      for (const line of keptVersionLines(appId, versionId)) console.error(line);
      return finish(EXIT_INTERRUPTED, { canceled: false });
  }
}

/** Wait for the version, configure or activate it as asked, and report; a service error keeps the version. */
async function settleAndReport(
  deps: DeployDeps,
  target: { appId: string; versionId: string; deadline?: number },
  opts: DeployOptions,
  end: DeployEnding,
  signal: AbortSignal,
): Promise<number> {
  let outcome: SettleOutcome;
  try {
    outcome = await settleVersion(
      deps,
      {
        ...target,
        timeoutSec: end.timeoutSec,
        // Set after an upload: the complete retries and the validation wait share one --timeout.
        activate: Boolean(opts.activate),
        // On an upload the site root and entry went to start as hints; only --version configures.
        siteRoot: opts.version ? opts.siteRoot : undefined,
        entry: opts.version ? opts.entry : undefined,
        spa: Boolean(opts.spa),
      },
      signal,
    );
  } catch (error) {
    const reason = await describeDeployFailure(deps, error, target.appId, !opts.app);
    logger.debug(
      'Hosted deploy ending failed',
      ...sanitizeLogArgs({ name: error instanceof Error ? error.constructor.name : typeof error }),
    );
    console.error(chalk.red(reason));
    for (const line of keptVersionLines(target.appId, target.versionId)) console.error(line);
    if (end.json) outputJson(finalDocument('error', end.ids, end.checks, { error: reason }));
    return 1;
  }
  return reportSettled(outcome, end);
}

/**
 * Upload the checked input as a new app or a new version (or take the existing version of --version),
 * wait for its checks, and report the outcome; returns the exit code. During the upload a first Ctrl-C,
 * SIGTERM or SIGHUP cancels the started version; during the wait it leaves the version and prints the
 * commands to check and activate it. A second signal exits 130 at once with the same commands.
 */
export async function uploadAndReport(
  client: CodeMieClient,
  argPath: string | undefined,
  opts: DeployOptions,
  checks: DeployChecks | undefined,
): Promise<number> {
  const json = Boolean(opts.json);
  const ids: DeployIds = { app_id: opts.app, version_id: opts.version };
  const end: DeployEnding = {
    ids,
    checks,
    capabilities: checks?.capabilities ?? (await client.hostedApplications.capabilities()),
    json,
    timeoutSec: Number(opts.timeout ?? DEFAULT_TIMEOUT_SECONDS),
  };
  const deps: DeployDeps = {
    hosted: client.hostedApplications,
    emit: (found) => {
      Object.assign(ids, found);
      if (json) {
        console.error(JSON.stringify(found));
      } else if (found.app_id) {
        console.log(`App created: ${found.app_id}`);
      } else if (found.version_id) {
        console.log(`Version started: ${found.version_id}`);
      }
    },
    log: (line) => console.error(line),
    // Not unref'd: during the wait between tries of complete this timer is all that keeps the process alive.
    sleep: (ms) => new Promise<void>((resolve) => setTimeout(resolve, ms)),
    refusalContext: (appId, error) => hostedErrorContext(client, appId, error),
  };

  let phase: 'upload' | 'wait' = 'upload';
  const onForcedExit = (): void => {
    if (phase === 'wait' && ids.app_id && ids.version_id) {
      console.error(`Version ${ids.version_id} of app ${ids.app_id} is kept.`);
      for (const line of keptVersionLines(ids.app_id, ids.version_id)) console.error(line);
    } else if (ids.app_id && ids.version_id) {
      console.error(`Version ${ids.version_id} may still be open. Cancel it with: ${CANCEL_CMD} ${ids.app_id} ${ids.version_id}`);
    } else if (ids.app_id && !opts.app) {
      console.error(redeployHint(ids.app_id, argPath));
    }
    if (json) {
      outputJson(finalDocument('interrupted', ids, checks, { canceled: false }));
    }
    process.exit(EXIT_INTERRUPTED);
  };
  const controller = new AbortController();
  const release = trapDeploySignals(controller, onForcedExit);
  try {
    let target: { appId: string; versionId: string; deadline?: number };
    if (opts.app && opts.version) {
      target = { appId: opts.app, versionId: opts.version };
    } else {
      if (!checks || argPath === undefined) {
        throw new ConfigurationError(`A path is required, unless --version configures an existing version. Usage: ${CMD} <path>`);
      }
      const { bytes, filename } = await buildArtifact(checks.input);
      const outcome = await runUpload(
        deps,
        {
          app: opts.app
            ? { id: opts.app }
            : { create: { name: opts.name ?? '', description: opts.description ?? '', project: opts.project ?? '' } },
          artifact: bytes,
          filename,
          routing: opts.spa ? 'spa_history' : 'static',
          siteRootHint: opts.siteRoot,
          entryHint: opts.entry,
          timeoutSec: end.timeoutSec,
          pollSec: POLL_SECONDS,
          inputPath: argPath,
        },
        controller.signal,
      );
      if (outcome.status !== 'queued') return reportOutcome(outcome, ids, checks, json);
      target = { appId: outcome.appId, versionId: outcome.versionId, deadline: outcome.deadline };
    }
    phase = 'wait';
    return await settleAndReport(deps, target, opts, end, controller.signal);
  } finally {
    release();
  }
}

function reportRefusals(refusals: string[], json: boolean, base: Record<string, unknown>): never {
  if (json) {
    outputJson({ ...base, refusals });
  }
  for (const refusal of refusals) {
    console.error(chalk.red(refusal));
  }
  return process.exit(1);
}

function printWarnings(checks: DeployChecks): void {
  for (const site of checks.otherSites) {
    console.error(chalk.yellow(`Loads from another site: ${site.host} (${site.count})`));
  }
  for (const link of checks.input.links) {
    console.error(chalk.yellow(`Link not followed: ${link}`));
  }
}

async function runDeploy(argPath: string | undefined, opts: DeployOptions): Promise<void> {
  const json = Boolean(opts.json);
  try {
    validateDeployOptions(argPath, opts);
  } catch (error) {
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  const client = await getSdkClient();
  const spinner = ora({ text: 'Checking the input...', stream: process.stderr }).start();
  let checks: DeployChecks | undefined;
  let exitCode = 0;
  try {
    if (argPath !== undefined) {
      checks = await checkAndScan(client, argPath, process.cwd());
    }
    spinner.stop();
    if (opts.dryRun && checks) {
      printWarnings(checks);
      if (json) {
        outputJson({
          dry_run: true,
          kind: checks.input.kind,
          filename: checks.input.filename,
          entries: checks.input.entries.length,
          other_sites: checks.otherSites,
          links: checks.input.links,
          refusals: [],
        });
      } else {
        console.log(
          chalk.green(`Dry run: ${checks.input.filename} (${checks.input.kind}, ${checks.input.entries.length} files) passes the checks. Nothing was uploaded.`),
        );
      }
      return;
    }
    if (checks) printWarnings(checks);
    exitCode = await uploadAndReport(client, argPath, opts, checks);
  } catch (error) {
    spinner.stop();
    if (error instanceof DeployInputRefusedError) {
      reportRefusals(error.refusals, json, { dry_run: Boolean(opts.dryRun) });
    }
    if (error instanceof ConfigurationError) {
      console.error(chalk.red(error.message));
      process.exit(1);
    }
    const ctx = opts.app ? await hostedErrorContext(client, opts.app, error) : {};
    handleHostedError(error, 'deploy hosted app', ctx);
  }
  if (exitCode !== 0) {
    process.exit(exitCode);
  }
}

/** Register `deploy` on the hosted-apps group. */
export function addDeployCommand(group: Command): void {
  group
    .command('deploy [path]')
    .description(
      'Upload an .html file, a .zip or a folder as a new app or a new version; --dry-run checks without uploading\n' +
        'Examples:\n' +
        `  $ ${CMD} page.html --name "Report" --description "Q3" --project my-project\n` +
        `  $ ${CMD} ./site --app <id> --site-root dist --entry index.html --activate\n` +
        `  $ ${CMD} ./site --dry-run --json`,
    )
    .option('--app <id>', 'Add a version to this app instead of creating one')
    .option('--name <name>', 'Name of a new app')
    .option('--description <text>', 'Description of a new app')
    .option('--project <name>', 'Project of a new app')
    .option(
      '--version <versionId>',
      'Wait for this existing version instead of uploading, configuring it with --site-root and --entry (needs --app, no path)',
    )
    .option('--site-root <dir>', 'Folder inside the upload that holds the site')
    .option('--entry <file>', 'Entry page inside the site root')
    .option('--spa', 'Serve the entry page for unknown paths')
    .option('--activate', 'Make the version live once it is ready')
    .option('--timeout <seconds>', 'How long to wait for the checks', String(DEFAULT_TIMEOUT_SECONDS))
    .option('--dry-run', 'Check the input and scan it for other sites; upload nothing')
    .option('--json', 'Output in JSON format')
    .action(async (argPath: string | undefined, opts: DeployOptions) => {
      await runDeploy(argPath, opts);
    });
}
