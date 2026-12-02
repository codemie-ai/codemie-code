import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import type { CodeMieClient } from 'codemie-sdk';
import { getSdkClient, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { ConfigurationError } from '@/utils/errors.js';
import {
  buildArtifact,
  checkDeployInput,
  DeployInputRefusedError,
  readDeployInput,
  type DeployInput,
} from './deploy-input.js';
import { describeFailure, redeployHint, runUpload, type DeployDeps, type UploadOutcome } from './deploy-flow.js';
import { handleHostedError } from './errors.js';
import { scanOtherSites, type OtherSite } from './external-loads.js';
import { trapDeploySignals } from './interrupt.js';

const CMD = 'codemie sdk hosted-apps deploy';
const CANCEL_CMD = 'codemie sdk hosted-apps cancel';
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
  const { limits } = await client.hostedApplications.capabilities();
  const input = await readDeployInput(argPath, cwd, limits);
  let refusals = checkDeployInput(input, limits);
  if (refusals.length === 0 && input.kind === 'folder') {
    await buildArtifact(input);
    refusals = checkDeployInput(input, limits);
  }
  if (refusals.length > 0) {
    throw new DeployInputRefusedError(refusals);
  }
  return { input, otherSites: await scanOtherSites(input) };
}

interface DeployIds {
  app_id?: string;
  version_id?: string;
}

/** The final --json document: both ids on every outcome, null when one does not exist. */
function finalDocument(status: string, ids: DeployIds, checks: DeployChecks, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    status,
    app_id: ids.app_id ?? null,
    version_id: ids.version_id ?? null,
    ...extra,
    other_sites: checks.otherSites,
    links: checks.input.links,
  };
}

/** Report the outcome of the upload steps; returns the exit code. The steps logged their failures already. */
function reportOutcome(outcome: UploadOutcome, ids: DeployIds, checks: DeployChecks, json: boolean): number {
  if (outcome.status === 'queued') {
    if (json) {
      outputJson(finalDocument('queued', ids, checks));
    } else {
      console.log(chalk.green(`Version ${outcome.versionId} of app ${outcome.appId} is uploaded and queued for checks.`));
    }
    return 0;
  }
  if (json) {
    const error = outcome.status === 'failed' ? { error: describeFailure(outcome.error, outcome.appId) } : {};
    outputJson(finalDocument(outcome.status, ids, checks, { canceled: outcome.canceled, ...error }));
  }
  return outcome.status === 'interrupted' ? EXIT_INTERRUPTED : 1;
}

/**
 * Upload the checked input as a new app or a new version and report the outcome; returns the exit code.
 * A first Ctrl-C, SIGTERM or SIGHUP cancels the started version; a second one exits 130 at once,
 * printing the version id and the cancel command. --version (no upload) is not available yet.
 */
export async function uploadAndReport(
  client: CodeMieClient,
  argPath: string | undefined,
  opts: DeployOptions,
  checks: DeployChecks | undefined,
): Promise<number> {
  if (!checks || argPath === undefined) {
    throw new ConfigurationError('Configuring an existing version with --version is not available yet.');
  }
  const json = Boolean(opts.json);
  const ids: DeployIds = { app_id: opts.app };
  const { bytes, filename } = await buildArtifact(checks.input);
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
  };

  const onForcedExit = (): void => {
    if (ids.app_id && ids.version_id) {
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
        timeoutSec: Number(opts.timeout ?? DEFAULT_TIMEOUT_SECONDS),
        pollSec: POLL_SECONDS,
        inputPath: argPath,
      },
      controller.signal,
    );
    return reportOutcome(outcome, ids, checks, json);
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
    handleHostedError(error, 'deploy hosted app', { appId: opts.app });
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
    .option('--version <versionId>', 'Configure this existing version instead of uploading (needs --app, no path)')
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
