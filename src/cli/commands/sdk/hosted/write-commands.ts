import type { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import type { CodeMieClient, HostedApplicationUpdateRequest, HostedWriteOptions } from 'codemie-sdk';
import { getSdkClient, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { appLink, hostedErrorContext, listOpenUploads } from '@/cli/commands/sdk/services/hosted-apps.js';
import { printTable, printEmpty, optional } from '@/cli/commands/sdk/utils/render.js';
import { handleHostedError } from './errors.js';

function startSpinner(text: string, json: boolean): ReturnType<typeof ora> {
  return ora({ text, stream: json ? process.stderr : process.stdout }).start();
}

async function fail(client: CodeMieClient, error: unknown, operation: string, appId: string): Promise<never> {
  return handleHostedError(error, operation, await hostedErrorContext(client, appId, error));
}

export function addWriteCommands(cmd: Command): void {
  cmd
    .command('activate <app-id> <version-id>')
    .description(
      'Make an accepted version the live one\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps activate <app-id> <version-id>',
    )
    .option('--json', 'Output in JSON format')
    .action(async (appId: string, versionId: string, opts) => {
      const json = Boolean(opts.json);
      const client = await getSdkClient();
      const spinner = startSpinner('Activating version...', json);
      try {
        const svc = client.hostedApplications;
        await svc.activate(appId, { version_id: versionId });
        const link = appLink(await svc.capabilities(), appId);
        spinner.stop();
        if (json) {
          outputJson({ app_id: appId, version_id: versionId, activated: true, link });
          return;
        }
        console.log(chalk.green(`Version ${versionId} of app ${appId} is live.`));
        if (link) console.log(`Open it at: ${link}`);
      } catch (error) {
        spinner.stop();
        await fail(client, error, 'activate hosted app version', appId);
      }
    });

  cmd
    .command('update <app-id>')
    .description(
      'Change the name or description of a hosted app\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps update <app-id> --name "New name"\n' +
        '  $ codemie sdk hosted-apps update <app-id> --description "Text" --etag \'"app:<id>:7"\'',
    )
    .option('--json', 'Output in JSON format')
    .option('--name <name>', 'New name')
    .option('--description <text>', 'New description')
    .option('--etag <etag>', 'Etag shown by "get", passed as given; read when omitted')
    .action(async (appId: string, opts) => {
      const json = Boolean(opts.json);
      const client = await getSdkClient();
      const spinner = startSpinner('Updating hosted app...', json);
      try {
        const changes: HostedApplicationUpdateRequest = {};
        if (opts.name !== undefined) changes.name = opts.name;
        if (opts.description !== undefined) changes.description = opts.description;
        const options: HostedWriteOptions = {};
        if (opts.etag !== undefined) options.if_match = opts.etag;
        const app = await client.hostedApplications.updateApplication(appId, changes, options);
        spinner.stop();
        if (json) {
          outputJson({ app_id: appId, updated: true, etag: app.etag ?? null });
          return;
        }
        console.log(chalk.green(`Updated app ${appId}.`));
      } catch (error) {
        spinner.stop();
        await fail(client, error, 'update hosted app', appId);
      }
    });

  cmd
    .command('delete <app-id>')
    .description(
      'Delete a hosted app\n' + 'Examples:\n' + '  $ codemie sdk hosted-apps delete <app-id>',
    )
    .option('--json', 'Output in JSON format')
    .action(async (appId: string, opts) => {
      const json = Boolean(opts.json);
      const client = await getSdkClient();
      const spinner = startSpinner('Deleting hosted app...', json);
      try {
        await client.hostedApplications.deleteApplication(appId);
        spinner.stop();
        if (json) {
          outputJson({ app_id: appId, deleted: true });
          return;
        }
        console.log(chalk.green(`Deleted app ${appId}.`));
      } catch (error) {
        spinner.stop();
        await fail(client, error, 'delete hosted app', appId);
      }
    });

  cmd
    .command('cancel <app-id> <version-id>')
    .description(
      'Cancel a version that is not accepted yet\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps cancel <app-id> <version-id>',
    )
    .option('--json', 'Output in JSON format')
    .action(async (appId: string, versionId: string, opts) => {
      const json = Boolean(opts.json);
      const client = await getSdkClient();
      const spinner = startSpinner('Canceling version...', json);
      try {
        await client.hostedApplications.cancelVersion(appId, versionId);
        spinner.stop();
        if (json) {
          outputJson({ app_id: appId, version_id: versionId, canceled: true });
          return;
        }
        console.log(chalk.green(`Canceled version ${versionId} of app ${appId}.`));
      } catch (error) {
        spinner.stop();
        await fail(client, error, 'cancel hosted app version', appId);
      }
    });

  cmd
    .command('uploads')
    .description(
      'List open uploads with their start time, or cancel some\n' +
        'Examples:\n' +
        '  $ codemie sdk hosted-apps uploads\n' +
        '  $ codemie sdk hosted-apps uploads --app <app-id>\n' +
        '  $ codemie sdk hosted-apps uploads --cancel <version-id> <version-id>',
    )
    .option('--json', 'Output in JSON format')
    .option('--app <id>', 'Only the uploads of this app (a manager may use it on any app)')
    .option('--cancel <version-id...>', 'Cancel these uploads')
    .action(async (opts) => {
      const json = Boolean(opts.json);
      const client = await getSdkClient();
      const spinner = startSpinner('Fetching open uploads...', json);
      try {
        const uploads = await listOpenUploads(client, opts.app);
        spinner.stop();

        const ids: string[] = opts.cancel ?? [];
        if (ids.length === 0) {
          if (json) {
            outputJson({ uploads });
            return;
          }
          if (uploads.length === 0) {
            printEmpty('open uploads');
            return;
          }
          printTable(uploads, [
            { header: 'App', width: 40, getValue: (u) => chalk.cyan(u.app_id) },
            { header: 'Version', width: 40, getValue: (u) => chalk.cyan(u.version_id) },
            { header: 'Started', width: 28, getValue: (u) => optional(u.created_at) },
          ]);
          return;
        }

        const canceled: string[] = [];
        const unknown: string[] = [];
        const failed: Array<{ version_id: string; error: string }> = [];
        for (const id of ids) {
          const upload = uploads.find((u) => u.version_id === id);
          if (!upload) {
            unknown.push(id);
            continue;
          }
          try {
            await client.hostedApplications.cancelVersion(upload.app_id, id);
            canceled.push(id);
          } catch (error) {
            failed.push({ version_id: id, error: error instanceof Error ? error.message : String(error) });
          }
        }
        const info = (line: string): void => (json ? console.error(line) : console.log(line));
        for (const id of canceled) info(chalk.green(`Canceled upload ${id}.`));
        for (const id of unknown) console.error(chalk.red(`No open upload with version id ${id}.`));
        for (const f of failed) console.error(chalk.red(`Could not cancel ${f.version_id}: ${f.error}`));
        if (json) outputJson({ canceled, unknown, failed });
        if (unknown.length > 0 || failed.length > 0) process.exitCode = 1;
      } catch (error) {
        spinner.stop();
        handleHostedError(error, 'list hosted app uploads', opts.app ? { appId: opts.app } : {});
      }
    });
}
