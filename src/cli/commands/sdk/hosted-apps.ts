import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import type { HostedApplicationListParams } from 'codemie-sdk';
import { getSdkClient, outputJson } from './utils/cli-utils.js';
import { handleHostedError } from './hosted/errors.js';
import { addDeployCommand } from './hosted/deploy.js';
import { addDownloadCommand } from './hosted/download.js';
import { addWriteCommands } from './hosted/write-commands.js';
import {
  VIEW_ONLY_NOTE,
  getAppDetails,
  listHostedApps,
  type HostedAppDetails,
  type HostedAppRow,
} from './services/hosted-apps.js';
import {
  printTable,
  printDetail,
  printEmpty,
  printListHeader,
  optional,
  yesNo,
  type TableColumn,
} from './utils/render.js';

/** The options of `list`, as Commander parses them. */
interface ListOptions {
  json?: boolean;
  scope?: HostedApplicationListParams['scope'];
  search?: string;
  limit?: string;
  cursor?: string;
  sort?: HostedApplicationListParams['sort'];
  artifactKind?: HostedApplicationListParams['artifact_kind'];
  versionState?: HostedApplicationListParams['version_state'];
  createdBy?: string;
  project?: string[];
  category?: string[];
  shared?: HostedApplicationListParams['shared'];
  status?: HostedApplicationListParams['status'];
}

interface GetOptions {
  json?: boolean;
  version?: string;
}

function collect(value: string, previous: string[] = []): string[] {
  return [...previous, value];
}

/** Under --json progress goes to stderr so stdout stays one document. */
function startSpinner(text: string, json: boolean): ReturnType<typeof ora> {
  return ora({ text, stream: json ? process.stderr : process.stdout }).start();
}

/** The SDK catalog filters of `list`; only the options given are set. */
function toListParams(opts: ListOptions): HostedApplicationListParams {
  const params: HostedApplicationListParams = {};
  if (opts.scope) params.scope = opts.scope;
  if (opts.search) params.q = opts.search;
  if (opts.limit) params.limit = parseInt(opts.limit, 10);
  if (opts.cursor) params.cursor = opts.cursor;
  if (opts.sort) params.sort = opts.sort;
  if (opts.artifactKind) params.artifact_kind = opts.artifactKind;
  if (opts.versionState) params.version_state = opts.versionState;
  if (opts.createdBy) params.created_by = opts.createdBy;
  if (opts.project) params.project = opts.project;
  if (opts.category) params.category = opts.category;
  if (opts.shared) params.shared = opts.shared;
  if (opts.status) params.status = opts.status;
  return params;
}

function printAppRows(res: { items: HostedAppRow[]; next_cursor: string | null }): void {
  if (res.items.length === 0) {
    printEmpty('hosted apps');
    return;
  }
  printListHeader('Hosted apps', res.items.length);
  const columns: TableColumn<HostedAppRow>[] = [
    { header: 'ID', width: 40, getValue: (a) => chalk.cyan(a.id) },
    { header: 'Name', width: 28, getValue: (a) => a.name },
    { header: 'Project', width: 18, getValue: (a) => optional(a.project) },
    { header: 'Creator', width: 18, getValue: (a) => optional(a.creator) },
    { header: 'Access', width: 8, getValue: (a) => a.access },
    {
      header: 'Active version',
      width: 40,
      getValue: (a) => (a.active_version_id ? a.active_version_id : yesNo(a.has_active_version)),
    },
  ];
  printTable(res.items, columns);
  if (res.next_cursor) {
    console.log(chalk.dim(`More results: --cursor ${res.next_cursor}`));
  }
}

async function runList(opts: ListOptions): Promise<void> {
  const json = Boolean(opts.json);
  const client = await getSdkClient({ json });
  const spinner = startSpinner('Fetching hosted apps...', json);
  try {
    const res = await listHostedApps(client, toListParams(opts));
    spinner.stop();
    if (json) {
      outputJson(res);
      return;
    }
    printAppRows(res);
  } catch (error) {
    spinner.stop();
    handleHostedError(error, 'list hosted apps', {}, json);
  }
}

function addListCommand(cmd: Command): void {
  cmd
    .command('list')
    .description(
      'List hosted apps you may open\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps list\n' +
        '  $ codemie sdk hosted-apps list --scope mine --search report --json',
    )
    .option('--json', 'Output in JSON format')
    .option('--scope <scope>', 'mine, project, marketplace or shared')
    .option('--search <text>', 'Search text over name and description')
    .option('--limit <n>', 'Page size (1-100)')
    .option('--cursor <cursor>', 'next_cursor of the previous page')
    .option('--sort <sort>', 'updated_desc, created_desc or name_asc')
    .option('--artifact-kind <kind>', 'Filter by artifact kind')
    .option('--version-state <state>', 'Filter by version state')
    .option('--created-by <name>', 'Creator display name')
    .option('--project <name>', 'Project name (repeatable)', collect)
    .option('--category <id>', 'Category id (repeatable)', collect)
    .option('--shared <kind>', 'mine scope only: private, people or project')
    .option('--status <status>', 'mine scope only: draft, published or unpublished')
    .action(async (opts: ListOptions) => {
      await runList(opts);
    });
}

function printAppDetails(details: HostedAppDetails): void {
  const { app } = details;
  printDetail([
    { label: 'ID', value: chalk.cyan(app.id) },
    { label: 'Name', value: app.name },
    { label: 'Description', value: optional(app.description) },
    { label: 'Project', value: optional(app.project) },
    { label: 'Creator', value: optional(app.created_by?.name ?? app.created_by?.username) },
    { label: 'Active version', value: optional(app.active_version_id) },
    { label: 'Your access', value: details.access === 'manage' ? 'manage' : 'view only' },
    { label: 'Etag', value: optional(details.etag) },
  ]);
  // On its own line, not in a table cell, which would cut it short.
  if (details.link) console.log(`Link: ${details.link}`);
  if (details.versions.length > 0) {
    console.log(chalk.bold('\nVersions'));
    printTable(details.versions, [
      { header: 'ID', width: 40, getValue: (v) => chalk.cyan(v.id) },
      { header: 'Seq', width: 6, getValue: (v) => String(v.sequence) },
      { header: 'Validation', width: 24, getValue: (v) => v.validation_state },
      { header: 'Security', width: 16, getValue: (v) => optional(v.security_state) },
    ]);
  }
  if (details.validation) {
    console.log(chalk.bold('\nValidation report'));
    console.log(JSON.stringify(details.validation, null, 2));
  }
  if (details.access === 'view') {
    console.log(chalk.dim(`\n${VIEW_ONLY_NOTE}`));
  }
}

async function runGet(id: string, opts: GetOptions): Promise<void> {
  const json = Boolean(opts.json);
  const client = await getSdkClient({ json });
  const spinner = startSpinner('Fetching hosted app...', json);
  try {
    const details = await getAppDetails(client, id, opts.version);
    spinner.stop();
    if (json) {
      outputJson(details);
      return;
    }
    printAppDetails(details);
  } catch (error) {
    spinner.stop();
    handleHostedError(error, 'get hosted app', { appId: id }, json);
  }
}

function addGetCommand(cmd: Command): void {
  cmd
    .command('get <id>')
    .description(
      'Show a hosted app, its etag, versions with validation and security state, and its link\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps get <id>\n' +
        '  $ codemie sdk hosted-apps get <id> --version <version-id> --json',
    )
    .option('--json', 'Output in JSON format')
    .option('--version <versionId>', 'Also show the validation report of this version')
    .action(async (id: string, opts: GetOptions) => {
      await runGet(id, opts);
    });
}

/**
 * Build the `hosted-apps` command group: list, get, download, deploy, activate, update, delete,
 * cancel and uploads. Registering throws nothing; each subcommand maps its own failures to a
 * message and exit code 1 (130 when interrupted).
 *
 * @returns The `hosted-apps` command, ready to add to `codemie sdk`
 */
export function createHostedAppsSubcommand(): Command {
  const cmd = new Command('hosted-apps').description('Manage hosted apps');
  addListCommand(cmd);
  addGetCommand(cmd);
  addDownloadCommand(cmd);
  addDeployCommand(cmd);
  addWriteCommands(cmd);
  return cmd;
}
