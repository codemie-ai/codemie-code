/** Best-effort sync after a global CLI install or update. */
import { getInvocationContext } from '@/utils/invocation-context.js';
import { canPromptUser } from '@/utils/interactive.js';
import { shouldRunUpgradeNotice } from '@/utils/whatsnew.js';
import { PACKAGE_ROOT, bundledPluginDir } from './bundled.js';
import { assess, type Assessment } from './decision.js';
import { detectOrca } from './detect.js';
import { runInstaller, type InstallerAction, type InstallerDeps, type InstallerResult } from './installer.js';
import { createRunner, type OrcaRunner } from './runner.js';
import {
  claimInstallOffer, finishPluginSync, pluginSyncPending, queuePluginSync, releaseInstallOffer, writePackageRootMarker,
} from './state.js';

/** Total time all Orca calls that detect the need for an offer may take; the prompt itself is not counted. */
export const OFFER_BUDGET_MS = 2000;

export interface OfferStdio {
  stdin: { isTTY?: boolean };
  stdout: { isTTY?: boolean };
}

/**
 * Whether this launch may show the offer. Everything is read from the arguments except `canPrompt`
 * (defaults to `canPromptUser()`, which reads process.stdin and CODEMIE_AGENT).
 */
export function shouldOfferOrcaPlugin(
  argv: string[],
  env: NodeJS.ProcessEnv,
  stdio: OfferStdio,
  canPrompt: () => boolean = canPromptUser,
): boolean {
  if (env.NODE_ENV === 'test' || env.VITEST) return false;
  if (env.CI) return false;
  if (env.CODEMIE_ORCA_PLUGIN_OFFER === '0') return false;
  if (env.CODEMIE_NO_PROMPTS === '1') return false;
  if (!stdio.stdin.isTTY || !canPrompt()) return false;
  // Same rule as the what's-new notice: stdout is a TTY, not a hook, not --version/--help/--task.
  if (argv.includes('-h') || !shouldRunUpgradeNotice(argv, stdio.stdout.isTTY)) return false;
  const invocation = getInvocationContext({ argv: ['node', 'codemie', ...argv] });
  if (invocation.silent || invocation.json || invocation.completion) return false;
  return !argv.includes('orca-plugin');
}

export interface OfferDeps {
  writeMarker: () => Promise<void>;
  claim: () => Promise<boolean>;
  release: () => Promise<void>;
  finish: () => Promise<void>;
  /** The Orca command, or null when not found. */
  detect: () => Promise<string | null>;
  /** `timeoutMs` bounds one call; omitted = the runner default. */
  makeRunner: (cmd: string, timeoutMs?: number) => OrcaRunner;
  assess: (runner: OrcaRunner) => Promise<Assessment>;
  install: (options: { action: InstallerAction; deps: InstallerDeps }) => Promise<InstallerResult>;
  confirm: (question: string) => Promise<boolean>;
  write: (text: string) => void;
  isTTY: boolean;
  budgetMs: number;
}

export function defaultOfferDeps(): OfferDeps {
  return {
    writeMarker: () => writePackageRootMarker(),
    claim: claimInstallOffer,
    release: releaseInstallOffer,
    finish: finishPluginSync,
    detect: () => detectOrca(),
    makeRunner: createRunner,
    assess: (runner) => assess(runner),
    install: runInstaller,
    confirm: async (question) => {
      const inquirer = (await import('inquirer')).default;
      const { confirm } = await inquirer.prompt([{ type: 'confirm', name: 'confirm', message: question, default: false }]);
      return Boolean(confirm);
    },
    write: (text) => {
      process.stdout.write(text);
    },
    isTTY: canPromptUser() && Boolean(process.stdout.isTTY),
    budgetMs: OFFER_BUDGET_MS,
  };
}

/** Race `work` against a timer that is always cleared; undefined on timeout. */
async function withinBudget<T>(work: Promise<T>, ms: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<undefined>((resolve) => {
    timer = setTimeout(() => resolve(undefined), ms);
  });
  work.catch(() => undefined); // a late failure after the drop must not become an unhandled rejection
  try {
    return await Promise.race([work, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Detect and assess inside the budget; undefined when Orca is absent, failing or too slow. */
async function probe(deps: OfferDeps): Promise<{ cmd: string; assessment: Extract<Assessment, { status: 'ok' }> } | undefined> {
  const started = Date.now();
  const remaining = (): number => Math.max(1, deps.budgetMs - (Date.now() - started));
  const found = await withinBudget(
    (async () => {
      const cmd = await deps.detect();
      if (!cmd) return undefined;
      const assessment = await deps.assess(deps.makeRunner(cmd, remaining()));
      return assessment.status === 'ok' ? { cmd, assessment } : undefined;
    })(),
    deps.budgetMs,
  );
  return found;
}

export async function runOffer(overrides: Partial<OfferDeps> = {}): Promise<void> {
  try {
    const deps: OfferDeps = { ...defaultOfferDeps(), ...overrides };
    const probed = await probe(deps);
    if (!probed) return;
    const { cmd, assessment } = probed;
    const action = assessment.decision.action;

    // A separate development checkout must keep its source and CLI marker.
    if (action === 'take-over') {
      await deps.finish();
      return;
    }
    if (action === 'up-to-date') {
      await deps.writeMarker();
      await deps.finish();
      return;
    }
    if (action === 'install') {
      // For a trusted worker Orca prints the actual grants and exits 3 before
      // writing anything. Use that confirmation as the only install question.
      if (!deps.isTTY || !assessment.needsApproval) return;
      if (!await deps.claim()) {
        await deps.finish();
        return;
      }
    }
    // Moving the source is an `orca plugin install`, for which Orca may want approval. Only a terminal
    // can give it: ask there, and keep the sync pending until one could.
    const repoint = assessment.decision.action === 'update' && assessment.decision.repoint === true;
    const canAsk = deps.isTTY && (action === 'install' || repoint);
    let asked = false;
    let completed = false;
    try {
      const result = await deps.install({
        action,
        deps: {
          runner: deps.makeRunner(cmd),
          automatic: true,
          isTTY: canAsk,
          confirm: question => {
            asked = true;
            return deps.confirm(question);
          },
          write: deps.write,
        },
      });
      completed = result.exitCode === 0;
      if (completed || asked || (result.declined && !repoint)) await deps.finish();
    } finally {
      if (action === 'install' && !asked && !completed) await deps.release();
    }
  } catch {
    /* never fail the CLI */
  }
}

/**
 * Sync the Orca plugin shipped in the package at `packageRoot` (default: the running package). The
 * versioned installer passes the version folder it just activated, whose plugin and package root
 * differ from those of the code that runs the install.
 */
export async function syncAfterInstall(packageRoot: string = PACKAGE_ROOT): Promise<void> {
  if (process.env.CI || process.env.NODE_ENV === 'test' || process.env.VITEST) return;
  await queuePluginSync(packageRoot);
  const bundledDir = bundledPluginDir(packageRoot);
  await runOffer({
    isTTY: shouldOfferOrcaPlugin([], process.env, process),
    writeMarker: () => writePackageRootMarker(packageRoot),
    assess: (runner) => assess(runner, bundledDir),
    install: (options) => runInstaller({ ...options, deps: { ...options.deps, bundledDir, packageRoot } }),
  });
}

export async function resumePluginSync(): Promise<void> {
  if (await pluginSyncPending()) await runOffer();
}
