#!/usr/bin/env node

/**
 * CodeMie CLI Wrapper
 * Entry point for the codemie executable
 */

import { fileURLToPath } from 'node:url';
import { handoff } from './handoff.js';
import { relaunch, consumeRelaunchMarker } from './relaunch.js';

// The active version folder runs this command when one is installed (bin/handoff.js); else the
// code below. Nothing under dist/ is loaded before this decision.
if (!(await handoff('codemie'))) {
  // Tolerate EPIPE when stdout/stderr is piped into a consumer that closes early
  // (e.g. `codemie | head -1`). Without a handler, Node throws on the next write
  // after the pipe closes, crashing the CLI mid-output.
  for (const stream of [process.stdout, process.stderr]) {
    stream.on('error', err => {
      if (err && err.code === 'EPIPE') process.exit(0);
      throw err;
    });
  }

  // Set on the child this launcher starts after a startup auto-update: it must not check for
  // an update again (and so cannot relaunch in a loop). Read and cleared before any dynamic
  // import, so nothing loaded later sees it or passes it on to an agent it spawns.
  const isRelaunched = consumeRelaunchMarker();

  // Run through the hand-off under another bin name that this version does not ship: say what
  // replaces it, or that it is gone, instead of running `codemie` with that command's arguments.
  const handedOff = globalThis[Symbol.for('codemie.install-identity')];
  if (handedOff && handedOff.invokedAs !== 'codemie') {
    let message = `'${handedOff.invokedAs}' is not available in CodeMie ${handedOff.version}.`;
    try {
      const { AgentRegistry } = await import('../dist/agents/registry.js');
      const { getAgentLauncherCommand } = await import('../dist/agents/core/agent-aliases.js');
      const { resolveAgentReplacement } = await import('../dist/cli/commands/shared/agent-replacement.js');
      const agent = AgentRegistry.getAllAgents().find(a => getAgentLauncherCommand(a.name) === handedOff.invokedAs);
      const notice = agent ? resolveAgentReplacement(agent, getAgentLauncherCommand).notice : undefined;
      if (notice) {
        message = `'${notice.old}' is not available in CodeMie ${handedOff.version}. Use '${notice.replacement}' instead.`;
      }
    } catch {
      // No replacement known: the plain message stands.
    }
    console.error(message);
    process.exit(1);
  }

  const { logger } = await import('../dist/utils/logger.js');
  const { getInvocationContext } = await import('../dist/utils/invocation-context.js');

  // A process an agent runs as a hook: its stdout is the agent's protocol channel
  // (Claude Code adds a hook's stdout to the model's context), so start-up output
  // stays off it, and no update check or prompt runs inside the agent's hook.
  // The agent also reads a hook's stderr on a blocking exit as the block reason,
  // so the logger never writes to the console there: the log file only.
  const invocation = getInvocationContext({ argv: process.argv });
  const isHookProcess = invocation.hook;
  // `codemie completion <shell>`: stdout is a script that gets eval'ed or redirected into a
  // file, so nothing but the script may reach it (not even debug logging). Like a hook, no
  // migrations, update check or what's-new notice run; unlike a hook, errors still print
  // (the logger console goes to stderr, never stdout).
  const isCompletion = invocation.completion;
  if (isHookProcess) {
    logger.setConsoleStream(null);
  } else if (isCompletion) {
    // The logger console writes both of its streams to the target, so routing it to stderr keeps
    // stdout pure while a failure the logger reports still reaches the user.
    logger.setConsoleStream(process.stderr);
  }

  // The daily OS scheduler job for `analytics sync run` invokes this script
  // unattended (no TTY, no user to prompt or notify). Detect that invocation
  // so migrations run silently and the update check / what's-new notice are
  // skipped. A manual `codemie analytics sync run` (no --scheduled) keeps
  // today's normal interactive startup.
  const isScheduledRun = invocation.scheduled;

  // A `--json` invocation: its stdout is the command's answer and a script parses it, so
  // start-up chatter (migration progress, update prompts, what's-new) stays off it. Unlike a
  // hook, the console stream is left alone: the command itself still prints to stdout.
  const isMachineOutput = invocation.json;

  // Imported after the console switch: their module graph logs at import time.
  const { MigrationRunner } = await import('../dist/migrations/index.js');
  const { checkAndPromptForUpdate } = await import('../dist/utils/cli-updater.js');

  // Auto-run pending migrations (happens at startup)
  // Migrations are tracked in ~/.codemie/migrations.json and only run once
  try {
    if (!isCompletion && await MigrationRunner.hasPending()) {
      const migrationResult = await MigrationRunner.runPending({
        // Show migration messages to user, except in a hook, an unattended run or for --json output
        silent: isHookProcess || isScheduledRun || isMachineOutput
      });
      // A silent run prints no failure line, and the logger writes errors to the console only in
      // debug mode, so a --json caller would never learn that a migration failed (it retries on
      // every start-up). One line on stderr keeps stdout pure JSON. A hook's console is nulled.
      if (isMachineOutput && !isHookProcess && migrationResult.failed > 0) {
        console.error(`Warning: ${migrationResult.failed} migration(s) failed; see the log file for details`);
      }
    }
  } catch (error) {
    // Don't block CLI if migration fails
    if (isHookProcess) {
      logger.warn('Warning: Migration failed:', error.message);
    } else {
      console.error('Warning: Migration failed:', error.message);
    }
  }

  // Check for CLI updates (silent by default, configurable via CODEMIE_AUTO_UPDATE)
  // Skip in test environments to avoid timeouts and network calls during testing
  // Skip for the unattended scheduled analytics sync job (no user to notify)
  // Non-blocking: failures don't prevent CLI from running
  // Skip in the relaunched child: the update was just installed
  const isTestEnvironment = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  // Relaunching after an update would lose the private session identity channel.
  const isOrcaExport = typeof process.send === 'function' && process.env.CODEMIE_ORCA_SESSION_IPC === '1';
  let updated = false;
  if (!isTestEnvironment && !isHookProcess && !isScheduledRun && !isMachineOutput && !isCompletion && !isRelaunched && !isOrcaExport) {
    try {
      updated = await checkAndPromptForUpdate();
    } catch (error) {
      // Silently fail - don't block CLI startup
    }
  }

  // An install just replaced the package files under this process. Modules it has already
  // loaded come from the old files and a later lazy import resolves against the new ones, so
  // run the same command again in a fresh process (migrations, what's-new and the command
  // itself all happen there). Never returns: it exits with the child's status. Nothing may
  // be imported between the install and this call.
  if (updated) {
    await relaunch({ script: fileURLToPath(import.meta.url), args: process.argv.slice(2) });
  }

  // Once-per-upgrade "What's new" notice from CHANGELOG.md (shares the
  // CODEMIE_TIPS off switch with feature tips). Non-blocking, minimal stdout.
  // shouldRunUpgradeNotice skips non-TTY stdout, `hook` invocations, and
  // invocations with their own output contract (--version/-V/--task/--help);
  // a hook process (`hook`, `sound`) or a `--json` invocation never reaches it. A
  // skipped notice writes no marker, so it shows on the next run in a terminal.
  // Also skipped for the unattended scheduled analytics sync job.
  if (!isTestEnvironment && !isHookProcess && !isScheduledRun && !isMachineOutput && !isCompletion) {
    try {
      const { readFileSync } = await import('node:fs');
      const { shouldRunUpgradeNotice, showUpgradeNotice } = await import('../dist/utils/whatsnew.js');

      if (shouldRunUpgradeNotice(process.argv.slice(2), process.stdout.isTTY)) {
        const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf-8'));
        const currentVersion = packageJson.version;
        if (currentVersion) {
          showUpgradeNotice(currentVersion);
        }
      }
    } catch (error) {
      // Silently fail - don't block CLI startup
    }
  }

  // Finish a global install that had no terminal or could not reach Orca.
  if (!isTestEnvironment && !isHookProcess && !isScheduledRun && !isMachineOutput && !isCompletion) {
    try {
      const { shouldOfferOrcaPlugin, resumePluginSync } = await import('../dist/utils/orca-plugin/offer.js');

      if (shouldOfferOrcaPlugin(process.argv.slice(2), process.env, { stdin: process.stdin, stdout: process.stdout })) {
        await resumePluginSync();
      }
    } catch (error) {
      // Silently fail - don't block CLI startup
    }
  }

  // Continue with normal CLI initialization
  import('../dist/cli/index.js').catch((error) => {
    console.error('Error:', error.message);
    process.exit(1);
  });
}
