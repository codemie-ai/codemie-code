/**
 * Start-up offer: once a new bundled plugin version (or a missing / foreign registration) is found in Orca,
 * ask the user in a terminal whether to install it. Best-effort: never throws, never fails the CLI.
 */
import { getInvocationContext } from '@/utils/invocation-context.js';
import { canPromptUser } from '@/utils/interactive.js';
import { shouldRunUpgradeNotice } from '@/utils/whatsnew.js';
import { fingerprintBundled } from './bundled.js';
import { assess, type Assessment } from './decision.js';
import { detectOrca } from './detect.js';
import { runInstaller, type InstallerAction, type InstallerDeps, type InstallerResult } from './installer.js';
import { createRunner, type OrcaRunner } from './runner.js';
import { PLUGIN_KEY, readDeclinedFingerprint, writeDeclinedFingerprint, writePackageRootMarker } from './state.js';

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
  fingerprint: () => Promise<string>;
  readDeclined: () => Promise<string | undefined>;
  writeDeclined: (fingerprint: string) => Promise<void>;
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
    fingerprint: () => fingerprintBundled(),
    readDeclined: readDeclinedFingerprint,
    writeDeclined: writeDeclinedFingerprint,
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
    // The plugin finds this CLI through the marker; refresh it before any Orca call.
    try {
      await deps.writeMarker();
    } catch {
      /* best-effort */
    }
    const fingerprint = await deps.fingerprint();
    if (fingerprint === (await deps.readDeclined())) return;

    const probed = await probe(deps);
    if (!probed) return;
    const { cmd, assessment } = probed;
    const { decision } = assessment;
    if (decision.action === 'up-to-date' || !deps.isTTY) return;

    if (decision.action !== 'take-over') {
      const what = decision.action === 'install' ? 'Install' : 'Update';
      const accepted = await deps.confirm(`${what} the bundled Orca plugin ${PLUGIN_KEY} (sessions, analytics, profiles and budgets)?`);
      if (!accepted) {
        await deps.writeDeclined(fingerprint);
        return;
      }
    }
    // Take-over keeps the installer's own confirmation; Orca's approval step is asked by the installer too.
    const result = await deps.install({
      action: decision.action === 'update' ? 'update' : 'install',
      deps: { runner: deps.makeRunner(cmd), confirm: deps.confirm, isTTY: deps.isTTY, write: deps.write },
    });
    if (result.declined) await deps.writeDeclined(fingerprint);
  } catch {
    /* never fail the CLI */
  }
}
