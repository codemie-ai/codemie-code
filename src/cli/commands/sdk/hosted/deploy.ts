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
import { handleHostedError, type HostedRefusalContext } from './errors.js';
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
  /** `--spa` (true) or `--no-spa` (false); unset, a new version keeps the routing of the live version. */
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
  /** Why there was no other-sites scan, when the scanner could not be loaded. */
  scanWarning?: string;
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
  if (opts.version && opts.dryRun) {
    throw new ConfigurationError('--dry-run checks a path; it cannot be combined with --version.');
  }
  if (opts.version && !opts.app) {
    throw new ConfigurationError('--version needs --app: name the app the version belongs to.');
  }
  if (opts.version && ((opts.siteRoot === undefined) !== (opts.entry === undefined) || (opts.spa !== undefined && opts.siteRoot === undefined))) {
    throw new ConfigurationError(
      'With --version, pass --site-root and --entry together (and --spa or --no-spa only with them) to configure the version, or none of them to wait for it.',
    );
  }
  if (opts.timeout !== undefined && !(/^\d+$/.test(opts.timeout) && Number(opts.timeout) > 0)) {
    throw new ConfigurationError('--timeout must be a whole number of seconds above zero.');
  }
  if (opts.app) {
    const given = (['name', 'description', 'project'] as const).find((key) => opts[key] !== undefined);
    if (given) {
      const change =
        given === 'project'
          ? ' An app stays in the project it was created in.'
          : ` To change it, run: ${HOSTED_CMD} update ${opts.app} --${given} <value>`;
      throw new ConfigurationError(`--${given} is for a new app; --app adds a version to an existing app and keeps its details.${change}`);
    }
  }
  if (!opts.app && !opts.dryRun) {
    const missing = (['name', 'description', 'project'] as const).filter((key) => !opts[key]).map((key) => `--${key}`);
    if (missing.length > 0) {
      const flags = missing.length === 1 ? missing[0] : `${missing.slice(0, -1).join(', ')} and ${missing.at(-1)}`;
      throw new ConfigurationError(
        `A new app needs ${flags}. Pass ${missing.length === 1 ? 'it' : 'them'}, or use --app to add a version to an existing app.`,
      );
    }
  }
}

/** The site root as the platform names it: no leading `./` or trailing `/`; "" is the upload's top level (`.`). */
export function normalizeSiteRoot(siteRoot: string): string {
  const root = siteRoot.replace(/^(\.\/)+/, '').replace(/\/+$/, '');
  return root === '.' ? '' : root;
}

/**
 * The entry page as the platform lists it: the path from the upload's top. `--entry` names the page
 * inside the (normalized) site root, so a root other than the top level is put in front of it, unless
 * the entry already starts with it.
 */
export function entryFromUploadRoot(root: string | undefined, entry: string): string {
  if (!root) return entry;
  return entry.startsWith(`${root}/`) ? entry : `${root}/${entry}`;
}

/** `--site-root` and `--entry` as the platform names them; each is absent when not given. */
function siteChoice(opts: DeployOptions): { root?: string; entry?: string } {
  const root = opts.siteRoot === undefined ? undefined : normalizeSiteRoot(opts.siteRoot);
  return { root, entry: opts.entry === undefined ? undefined : entryFromUploadRoot(root, opts.entry) };
}

/**
 * Refuse before anything is read or sent when the platform says this account can neither create nor view
 * hosted apps (the feature is off, or not available for the account): its limits are then empty, so a
 * dry run would otherwise pass checks a real deploy cannot.
 */
export function requireHostingAvailable(capabilities: HostedApplicationCapabilities): void {
  if (capabilities.create || capabilities.view) return;
  const reason = capabilities.disabled_reason ? ` (${capabilities.disabled_reason.replace(/\.$/, '')})` : '';
  throw new ConfigurationError(`Hosted apps are not available here${reason}. Nothing was uploaded.`);
}

/** Read the input, check it against the limits (packing a folder first), and scan it for other sites. */
export async function checkAndScan(
  client: CodeMieClient,
  argPath: string,
  cwd: string,
): Promise<DeployChecks> {
  const capabilities = await client.hostedApplications.capabilities();
  requireHostingAvailable(capabilities);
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
  const scan = await scanOtherSites(input);
  return { input, otherSites: scan.sites, scanWarning: scan.warning, capabilities };
}

interface DeployIds {
  app_id?: string;
  version_id?: string;
}

/** What the ending of a deploy reports with; filled in as the deploy goes. */
interface DeployEnding {
  /** The ids passed in, then each id as soon as it exists. */
  ids: DeployIds;
  /** Absent on --version, which reads no input, and before the input is checked. */
  checks?: DeployChecks;
  /** Absent until read; without it there is no link. */
  capabilities?: HostedApplicationCapabilities;
  json: boolean;
  timeoutSec: number;
  /** The routing the upload sent, once chosen. */
  routing?: Routing;
}

type Routing = 'static' | 'spa_history';

interface SettleTarget {
  appId: string;
  versionId: string;
  deadline?: number;
}

/** The final --json document: both ids on every outcome, null when one does not exist, and the app link. */
function finalDocument(status: string, end: DeployEnding, extra: Record<string, unknown> = {}): Record<string, unknown> {
  const appId = end.ids.app_id;
  return {
    status,
    app_id: appId ?? null,
    version_id: end.ids.version_id ?? null,
    link: appId && end.capabilities ? appLink(end.capabilities, appId) : null,
    ...extra,
    ...(end.routing ? { routing: end.routing } : {}),
    other_sites: end.checks?.otherSites ?? [],
    links: end.checks?.input.links ?? [],
    ...(end.checks?.scanWarning ? { scan_warning: end.checks.scanWarning } : {}),
  };
}

/** Where to open the app once live, its page otherwise; null when the platform publishes no UI origin. */
function linkLine(end: DeployEnding, appId: string, live: boolean): string | null {
  const link = end.capabilities ? appLink(end.capabilities, appId) : null;
  if (!link) return null;
  return live ? `Open it at: ${link}` : `App page: ${link}`;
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

/**
 * Report an upload that did not reach the wait; returns the exit code. The steps logged their failures
 * already. A failed upload is `upload_failed` in the final document, apart from `failed`, a version the
 * checks refused: nothing was checked, so the page itself may be fine.
 */
function reportOutcome(outcome: Exclude<UploadOutcome, { status: 'queued' }>, end: DeployEnding): number {
  const line = outcome.appId ? linkLine(end, outcome.appId, false) : null;
  if (line) console.error(line);
  if (end.json) {
    const failed = outcome.status === 'failed';
    const error = failed ? { error: outcome.failureText ?? describeFailure(outcome.error, outcome.appId) } : {};
    outputJson(finalDocument(failed ? 'upload_failed' : outcome.status, end, { canceled: outcome.canceled, ...error }));
  }
  return outcome.status === 'interrupted' ? EXIT_INTERRUPTED : 1;
}

/** Print how the version settled; returns the exit code and the fields the final document adds. */
function printSettled(outcome: SettleOutcome, end: DeployEnding): { code: number; extra?: Record<string, unknown> } {
  const { appId, versionId } = outcome;
  const which = `Version ${versionId} of app ${appId}`;
  const info = (line: string): void => (end.json ? console.error(line) : console.log(line));

  switch (outcome.status) {
    case 'accepted': {
      const warn = (): void => {
        for (const warning of outcome.warnings) console.error(chalk.yellow(`Warning from the checks: ${warning}`));
      };
      if (outcome.activated) {
        info(chalk.green(`${which} is live.`));
        warn();
      } else {
        info(chalk.green(`${which} passed the checks and is not live yet.`));
        warn();
        info(`Make it live with: ${HOSTED_CMD} activate ${appId} ${versionId}`);
      }
      return { code: 0, extra: { activated: outcome.activated, warnings: outcome.warnings } };
    }
    case 'failed':
    case 'rejected': {
      const verdict = outcome.status === 'failed' ? 'failed the checks' : 'was rejected by the checks';
      console.error(chalk.red(`${which} ${verdict}${outcome.reasons.length > 0 ? ':' : '.'}`));
      for (const reason of outcome.reasons) console.error(chalk.red(`  - ${reason}`));
      console.error(`See the report with: ${HOSTED_CMD} get ${appId} --version ${versionId}`);
      return { code: 1, extra: { reasons: outcome.reasons } };
    }
    case 'awaiting_configuration':
      console.error(chalk.yellow(`${which} needs a site root and an entry page.`));
      // The platform names the upload's top level "", which --site-root takes as ".".
      console.error(`Site roots found: ${listOrNone(outcome.roots.map((root) => root || '.'))}`);
      console.error(`Entry pages found: ${listOrNone(outcome.entries)}`);
      console.error(`Choose them with: ${CMD} --app ${appId} --version ${versionId} --site-root <dir> --entry <file> [--spa]`);
      return { code: 1, extra: { roots: outcome.roots, entries: outcome.entries } };
    case 'canceled':
      console.error(chalk.red(`${which} was canceled, so it will not go live.`));
      return { code: 1 };
    case 'timeout':
      console.error(chalk.yellow(`${which} was not checked within ${end.timeoutSec} s. It is kept.`));
      for (const line of keptVersionLines(appId, versionId)) console.error(line);
      return { code: 1 };
    case 'interrupted':
      console.error(`Interrupted. ${which} is kept.`);
      for (const line of keptVersionLines(appId, versionId)) console.error(line);
      return { code: EXIT_INTERRUPTED, extra: { canceled: false } };
  }
}

/** Report how the version settled, with the app link; returns the exit code. Under --json only the final document goes to stdout. */
function reportSettled(outcome: SettleOutcome, end: DeployEnding): number {
  const { code, extra } = printSettled(outcome, end);
  const line = linkLine(end, outcome.appId, outcome.status === 'accepted' && outcome.activated);
  if (line && (end.json || code !== 0)) console.error(line);
  else if (line) console.log(line);
  if (end.json) outputJson(finalDocument(outcome.status, end, extra));
  return code;
}

/** Wait for the version, configure or activate it as asked, and report; a service error keeps the version. */
async function settleAndReport(
  deps: DeployDeps,
  target: SettleTarget,
  opts: DeployOptions,
  end: DeployEnding,
  signal: AbortSignal,
): Promise<number> {
  // On an upload the site root and entry went to start as hints; only --version configures.
  const site = opts.version ? siteChoice(opts) : {};
  let outcome: SettleOutcome;
  try {
    outcome = await settleVersion(
      deps,
      {
        ...target,
        timeoutSec: end.timeoutSec,
        // Set after an upload: the upload, the complete retries and the validation wait share one --timeout.
        activate: Boolean(opts.activate),
        siteRoot: site.root,
        entry: site.entry,
        spa: opts.spa,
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
    if (end.json) outputJson(finalDocument('error', end, { error: reason }));
    return 1;
  }
  return reportSettled(outcome, end);
}

/** The upload steps' dependencies: each id is recorded in `end` and announced as soon as it exists. */
function deployDeps(client: CodeMieClient, end: DeployEnding): DeployDeps {
  return {
    hosted: client.hostedApplications,
    emit: (found) => {
      Object.assign(end.ids, found);
      if (end.json) {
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
}

/** A second signal: print what is left for the phase the deploy is in, then exit 130. */
function forcedExit(end: DeployEnding, phase: 'upload' | 'wait', opts: DeployOptions, argPath: string | undefined): never {
  const { app_id: appId, version_id: versionId } = end.ids;
  if (phase === 'wait' && appId && versionId) {
    console.error(`Version ${versionId} of app ${appId} is kept.`);
    for (const line of keptVersionLines(appId, versionId)) console.error(line);
  } else if (appId && versionId) {
    console.error(`Version ${versionId} may still be open. Cancel it with: ${CANCEL_CMD} ${appId} ${versionId}`);
  } else if (appId && !opts.app) {
    console.error(redeployHint(appId, argPath));
  }
  if (end.json) {
    outputJson(finalDocument('interrupted', end, { canceled: false }));
  }
  return process.exit(EXIT_INTERRUPTED);
}

const ROUTING_NAMES: Record<Routing, string> = { static: 'static', spa_history: 'single-page' };

/**
 * The routing of an upload: `--spa` or `--no-spa` when given. Otherwise a new version of an existing app
 * keeps the routing of its live version, as the platform takes routing from each upload and `static` would
 * drop a single-page app's deep links and reloads; a new app, or an app with no live version, is static. A
 * caller who only views the app gets no etag and is refused at start, so nothing is read for them.
 */
async function uploadRouting(deps: DeployDeps, opts: DeployOptions): Promise<{ routing: Routing; kept: boolean }> {
  if (opts.spa !== undefined) return { routing: opts.spa ? 'spa_history' : 'static', kept: false };
  if (!opts.app) return { routing: 'static', kept: false };
  const app = await deps.hosted.getApplication(opts.app);
  if (!app.etag || !app.active_version_id) return { routing: 'static', kept: false };
  const live = await deps.hosted.getVersion(opts.app, app.active_version_id);
  const mode = live.accepted?.routing_mode ?? live.requested_configuration?.routing_mode;
  return { routing: mode === 'spa_history' ? 'spa_history' : 'static', kept: true };
}

/** Upload the checked input as a new app or a new version; returns the version to wait for, or the exit code. */
async function uploadInput(
  deps: DeployDeps,
  argPath: string | undefined,
  opts: DeployOptions,
  end: DeployEnding,
  signal: AbortSignal,
): Promise<SettleTarget | number> {
  if (!end.checks || argPath === undefined) {
    throw new ConfigurationError(`A path is required, unless --version configures an existing version. Usage: ${CMD} <path>`);
  }
  const { bytes, filename } = await buildArtifact(end.checks.input);
  const site = siteChoice(opts);
  const { routing, kept } = await uploadRouting(deps, opts);
  end.routing = routing;
  const switchFlag = routing === 'spa_history' ? '--no-spa' : '--spa';
  deps.log(
    kept
      ? `Routing: ${ROUTING_NAMES[routing]}, as the live version (pass ${switchFlag} to change it).`
      : `Routing: ${ROUTING_NAMES[routing]}.`,
  );
  const outcome = await runUpload(
    deps,
    {
      app: opts.app
        ? { id: opts.app }
        : { create: { name: opts.name ?? '', description: opts.description ?? '', project: opts.project ?? '' } },
      artifact: bytes,
      filename,
      routing,
      // The top level is the platform's default root, and start refuses "." as a hint: send none.
      siteRootHint: site.root || undefined,
      entryHint: site.entry,
      timeoutSec: end.timeoutSec,
      pollSec: POLL_SECONDS,
      inputPath: argPath,
    },
    signal,
  );
  if (outcome.status !== 'queued') return reportOutcome(outcome, end);
  return { appId: outcome.appId, versionId: outcome.versionId, deadline: outcome.deadline };
}

/**
 * Upload the checked input as a new app or a new version (or take the existing version of --version),
 * wait for its checks, and report the outcome; returns the exit code. During the upload a first Ctrl-C,
 * SIGTERM or SIGHUP cancels the started version; during the wait it leaves the version and prints the
 * commands to check and activate it. A second signal exits 130 at once with the same commands.
 */
async function uploadAndReport(
  client: CodeMieClient,
  argPath: string | undefined,
  opts: DeployOptions,
  end: DeployEnding,
): Promise<number> {
  if (!end.capabilities && !end.checks) {
    end.capabilities = await client.hostedApplications.capabilities();
    requireHostingAvailable(end.capabilities);
  }
  end.capabilities ??= end.checks?.capabilities;
  const deps = deployDeps(client, end);
  let phase: 'upload' | 'wait' = 'upload';
  const controller = new AbortController();
  const release = trapDeploySignals(controller, () => forcedExit(end, phase, opts, argPath));
  try {
    const target =
      opts.app && opts.version
        ? { appId: opts.app, versionId: opts.version }
        : await uploadInput(deps, argPath, opts, end, controller.signal);
    if (typeof target === 'number') return target;
    phase = 'wait';
    return await settleAndReport(deps, target, opts, end, controller.signal);
  } finally {
    release();
  }
}

function printWarnings(checks: DeployChecks): void {
  if (checks.scanWarning) console.error(chalk.yellow(checks.scanWarning));
  for (const site of checks.otherSites) {
    console.error(chalk.yellow(`Loads from another site: ${site.host} (${site.count})`));
  }
  for (const link of checks.input.links) {
    console.error(chalk.yellow(`Link not followed: ${link}`));
  }
}

function reportDryRun(checks: DeployChecks, json: boolean): void {
  printWarnings(checks);
  if (json) {
    outputJson({
      dry_run: true,
      kind: checks.input.kind,
      filename: checks.input.filename,
      entries: checks.input.entries.length,
      other_sites: checks.otherSites,
      links: checks.input.links,
      ...(checks.scanWarning ? { scan_warning: checks.scanWarning } : {}),
      refusals: [],
    });
    return;
  }
  const { filename, kind, entries } = checks.input;
  const files = `${entries.length} ${entries.length === 1 ? 'file' : 'files'}`;
  // The allowed file types are the platform's to decide, so a dry run cannot vouch for them.
  const platformChecks = kind === 'html' ? '' : '; the platform checks the file types (browser build files only) after upload';
  console.log(
    chalk.green(`Dry run: ${filename} (${kind}, ${files}) passed the local checks. Nothing was uploaded${platformChecks}.`),
  );
}

/** End on an error that is the user's to fix: under --json the final document first, then the message; exit 1. */
function failDeploy(end: DeployEnding, error: unknown): never {
  const message = error instanceof Error ? error.message : String(error);
  if (end.json) outputJson(finalDocument('error', end, { error: message }));
  console.error(chalk.red(message));
  return process.exit(1);
}

/** End a deploy that failed outside every outcome; under --json the final document comes first. */
async function endWithError(client: CodeMieClient, opts: DeployOptions, end: DeployEnding, error: unknown): Promise<never> {
  if (error instanceof DeployInputRefusedError) {
    if (end.json) outputJson(finalDocument('refused', end, { dry_run: Boolean(opts.dryRun), refusals: error.refusals }));
    for (const refusal of error.refusals) console.error(chalk.red(refusal));
    return process.exit(1);
  }
  if (error instanceof ConfigurationError) return failDeploy(end, error);
  const ctx: HostedRefusalContext = opts.app ? await hostedErrorContext(client, opts.app, error) : {};
  if (end.json) outputJson(finalDocument('error', end, { error: describeFailure(error, ctx.appId, ctx) }));
  return handleHostedError(error, 'deploy hosted app', ctx);
}

async function runDeploy(argPath: string | undefined, opts: DeployOptions): Promise<void> {
  const end: DeployEnding = {
    ids: { app_id: opts.app, version_id: opts.version },
    json: Boolean(opts.json),
    timeoutSec: Number(opts.timeout ?? DEFAULT_TIMEOUT_SECONDS),
  };
  try {
    validateDeployOptions(argPath, opts);
  } catch (error) {
    failDeploy(end, error);
  }
  const client = await getSdkClient({ json: end.json });
  const spinner = ora({ text: 'Checking the input...', stream: process.stderr }).start();
  let exitCode = 0;
  try {
    if (argPath !== undefined) end.checks = await checkAndScan(client, argPath, process.cwd());
    spinner.stop();
    if (opts.dryRun && end.checks) return reportDryRun(end.checks, end.json);
    if (end.checks) printWarnings(end.checks);
    exitCode = await uploadAndReport(client, argPath, opts, end);
  } catch (error) {
    spinner.stop();
    await endWithError(client, opts, end, error);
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
    .option('--site-root <dir>', 'Folder inside the upload that holds the site ("." for the top level)')
    .option('--entry <file>', 'Entry page inside the site root (index.html, or the listed dist/index.html)')
    .option('--spa', 'Single-page app: serve the entry page for unknown paths (deep links, reloads)')
    .option('--no-spa', 'Static routing: unknown paths are not found. Without either, --app keeps the live version\'s routing')
    .option('--activate', 'Make the version live once it is ready')
    .option('--timeout <seconds>', 'How long the whole deploy may take: the upload, then the checks', String(DEFAULT_TIMEOUT_SECONDS))
    .option('--dry-run', 'Check the input and scan it for other sites; upload nothing')
    .option('--json', 'Output in JSON format')
    .action(async (argPath: string | undefined, opts: DeployOptions) => {
      await runDeploy(argPath, opts);
    });
}
