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
import { handleHostedError } from './errors.js';
import { scanOtherSites, type OtherSite } from './external-loads.js';

const CMD = 'codemie sdk hosted-apps deploy';
const DEFAULT_TIMEOUT_SECONDS = 1200;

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
  if (opts.timeout !== undefined && !(Number(opts.timeout) > 0)) {
    throw new ConfigurationError('--timeout must be a number of seconds above zero.');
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

/**
 * The upload and everything after it. Not available yet: it takes the parsed options and the checked
 * input and refuses, so a deploy without --dry-run changes nothing.
 */
export async function runUpload(
  _client: CodeMieClient,
  _opts: DeployOptions,
  _checks: DeployChecks | undefined,
): Promise<never> {
  throw new ConfigurationError('Upload is not available yet. Use --dry-run to check an input.');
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
    await runUpload(client, opts, checks);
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
