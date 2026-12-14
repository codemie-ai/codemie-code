/** The summary `codemie analytics sync install` prints after the job is registered. */

import { getCodemiePath } from '@/utils/paths.js';

import { lookbackText, webhookHost } from './format.js';
import type { InstallDeps } from './install.js';
import { redactSecrets } from './redact.js';
import type { RegisterResult } from './scheduler/index.js';
import type { SyncSettings } from './types.js';

export function printSummary(
  deps: InstallDeps,
  settings: SyncSettings,
  email: string,
  collectorPresent: boolean,
  registerResult: RegisterResult,
  reduction: string,
  localSummary: string[]
): void {
  deps.print('Analytics sync installed.');
  deps.print(`  Run time:         ${settings.at} local`);
  deps.print(`  Lookback window:  ${lookbackText(settings)}`);
  deps.print(`  Include external: ${settings.includeExternal}`);
  if (settings.webhookUrl !== undefined) {
    deps.print(`  Webhook:          ${webhookHost(settings.webhookUrl)}`);
  }
  if (settings.git !== undefined) {
    deps.print(`  Repository:       ${redactSecrets(settings.git.repoUrl)}`);
    if (settings.git.branch !== undefined) {
      deps.print(`  Branch:           ${settings.git.branch}`);
    }
    if (settings.git.path !== undefined) {
      deps.print(`  Path:             ${settings.git.path}`);
    }
  }
  deps.print(`  Email:            ${email}`);
  for (const line of localSummary) {
    deps.print(line);
  }
  deps.print(`  Prompt reduction: ${reduction}`);
  deps.print('');
  deps.print('Try it now:   codemie analytics sync run');
  deps.print('Check status: codemie analytics sync status');

  if (collectorPresent) {
    deps.print('');
    deps.print(
      'The standalone collector\'s job was taken over by this install; its last-sent marker ' +
        'was kept. Its folder can be deleted:'
    );
    deps.print(`  ${getCodemiePath('codemie-onboarding')}`);
  }

  if (registerResult.lingerWarning) {
    deps.print('');
    deps.print(`Warning: ${redactSecrets(registerResult.lingerWarning)}`);
  }
  if (registerResult.envWarning) {
    deps.print('');
    deps.print(`Warning: ${redactSecrets(registerResult.envWarning)}`);
  }
}
