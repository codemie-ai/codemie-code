#!/usr/bin/env node

/**
 * CodeMie CLI Wrapper
 * Entry point for the codemie executable
 */

import { readFile } from 'node:fs/promises';
import { handoff, handsBack, loadCommand } from './handoff.js';
import { RELAUNCH_MARKER, consumeRelaunchMarker } from './relaunch.js';

// The active version folder runs this command when one is installed (bin/handoff.js); else the
// code below. Nothing under dist/ is loaded before this decision.
if (!(await handoff('codemie'))) {
  // Tolerate EPIPE when stdout/stderr is piped into a consumer that closes early
  // (e.g. `codemie | head -1`). Without a handler, Node throws on the next write
  // after the pipe closes, crashing the CLI mid-output.
  const outputs = [process.stdout, process.stderr];
  const onOutputError = err => {
    if (err && err.code === 'EPIPE') process.exit(0);
    throw err;
  };
  for (const stream of outputs) stream.on('error', onOutputError);

  // Set by the previous release's launcher on the child it restarts after an in-place update (the
  // update into this release still does that): that child must not check for an update again.
  // Read and cleared before any dynamic import, so nothing loaded later sees it or passes it on
  // to an agent it spawns.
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

  // Everything the command needs loads before any start-up work below, so a damaged version folder
  // is found while the global copy can still take over (bin/handoff.js).
  const load = modules => loadCommand(modules).catch((error) => {
    if (handsBack(error)) {
      // The global copy starts over: give it the marker, and leave no second handler behind.
      if (isRelaunched) process.env[RELAUNCH_MARKER] = '1';
      for (const stream of outputs) stream.off('error', onOutputError);
      throw error;
    }
    console.error('Error:', error.message);
    process.exit(1);
  });

  const [{ logger }, { getInvocationContext }] = await load(async () => [
    await import('../dist/utils/logger.js'),
    await import('../dist/utils/invocation-context.js'),
  ]);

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
  // dist/cli/index.js runs the program when it is imported, so only its own imports load here, and
  // the file itself is read to prove that it is there.
  const [{ MigrationRunner }, { checkAndPromptForUpdate }] = await load(async () => [
    await import('../dist/migrations/index.js'),
    await import('../dist/utils/cli-updater.js'),
    await import('../dist/cli/program.js'),
    await import('../dist/cli/first-time.js'),
    await import('../dist/utils/system-proxy-dispatcher.js'),
    await import('../dist/cli/commands/shared/analytics-collection/local-notice.js'),
    await readFile(new URL('index.js', new URL('../dist/cli/', import.meta.url))),
  ]);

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

  // Check for CLI updates (background install by default, configurable via CODEMIE_AUTO_UPDATE).
  // A newer version installs in a detached process; this command goes on at once on the current
  // version and the next command uses the new one.
  // Skip in test environments to avoid timeouts and network calls during testing
  // Skip for the unattended scheduled analytics sync job (no user to notify)
  // Non-blocking: failures don't prevent CLI from running
  // Skip in a child the previous release relaunched after its update
  // Skip for `self-update` and `update`: the background install would hold the update lock, and
  // the command could not install in the foreground with progress
  const isTestEnvironment = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
  // An Orca session export keeps its private identity channel to the parent: no prompt there.
  const isOrcaExport = typeof process.send === 'function' && process.env.CODEMIE_ORCA_SESSION_IPC === '1';
  if (!isTestEnvironment && !isHookProcess && !isScheduledRun && !isMachineOutput && !isCompletion && !invocation.selfUpdate && !isRelaunched && !isOrcaExport) {
    try {
      await checkAndPromptForUpdate();
    } catch (error) {
      // Silently fail - don't block CLI startup
    }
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
