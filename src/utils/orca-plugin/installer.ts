/**
 * Installer for the bundled Orca plugin: `install | update | status` over an injected `OrcaRunner`.
 * Orca's output is passed through unchanged; approval is passed only after TTY confirmation.
 */
import { readFile } from 'fs/promises';
import { join } from 'path';
import { BUNDLED_PLUGIN_DIR, PACKAGE_ROOT } from './bundled.js';
import { assess, type Assessment, type Decision } from './decision.js';
import type { OrcaRunner } from './runner.js';
import { PLUGIN_KEY, writePackageRootMarker } from './state.js';

export type InstallerAction = 'install' | 'update' | 'status';

export interface InstallerDeps {
  /** Orca runner, or null when Orca was not found. */
  runner: OrcaRunner | null;
  /** Ask a yes/no question; only called when `isTTY` is true. */
  confirm: (question: string) => Promise<boolean>;
  isTTY: boolean;
  write: (text: string) => void;
  /** Defaults to the bundled plugin folder. */
  bundledDir?: string;
  /** Defaults to this package's root (what the marker records). */
  packageRoot?: string;
  /** Background sync must never switch source or silently install after a concurrent change. */
  automatic?: boolean;
  resolvePath?: (p: string) => Promise<string>;
}

export interface InstallerResult {
  /** Process exit code for an explicit command: 0 ok, non-zero for Orca missing/failing/not approved. */
  exitCode: number;
  status: 'ok' | 'orca-missing' | 'failing';
  decision?: Decision;
  /** The user (or the missing TTY) declined; nothing was changed. */
  declined?: boolean;
}

const HASH_PREFIX = 12;
const APPROVE_FLAG = /--approve[ \t=]+('[^'\n]*'|"[^"\n]*"|\S+)/;

/** The `--approve` value exactly as Orca printed it (shell quotes removed), or undefined. */
export function approveFrom(orcaOutput: string): string | undefined {
  const raw = APPROVE_FLAG.exec(orcaOutput)?.[1];
  if (!raw) return undefined;
  return /^(['"]).*\1$/.test(raw) ? raw.slice(1, -1) : raw;
}

async function bundledVersion(dir: string): Promise<string> {
  try {
    const manifest: unknown = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8'));
    const version = (manifest as { version?: unknown } | null)?.version;
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

const short = (hash: string | undefined): string => (hash ? hash.slice(0, HASH_PREFIX) : 'unknown');

function describeState(a: Extract<Assessment, { status: 'ok' }>, dir: string, version: string): string {
  const lines = [`Bundled plugin ${PLUGIN_KEY} v${version} (${dir}), hash ${short(a.bundledHash)}`];
  if (!a.installed) lines.push('Installed: no');
  else {
    lines.push(`Installed: yes, hash ${short(a.installed.contentHash)}, source ${a.installed.reference ?? 'unknown'}`);
  }
  const labels: Record<Decision['action'], string> = {
    install: 'not installed: `install` would add it',
    'up-to-date': 'up to date',
    update: 'bundled content differs: `update` would apply it',
    'take-over': 'registered from another source: `install` would take it over',
  };
  const repoint = a.decision.action === 'update' && a.decision.repoint;
  lines.push(
    `State: ${repoint ? 'registered from another folder of this install: `update` would move it here' : labels[a.decision.action]}`,
  );
  return `${lines.join('\n')}\n`;
}

export async function runInstaller(options: {
  action: InstallerAction;
  yes?: boolean;
  deps: InstallerDeps;
}): Promise<InstallerResult> {
  const { action, yes = false, deps } = options;
  const dir = deps.bundledDir ?? BUNDLED_PLUGIN_DIR;
  const { write } = deps;
  const canAsk = (): boolean => yes || deps.isTTY;

  const assessment = await assess(deps.runner, dir, deps.resolvePath);
  if (assessment.status === 'orca-missing') {
    write('Orca CLI not found. Install Orca, or set ORCA_CLI_COMMAND to its CLI path.\n');
    return { exitCode: 1, status: 'orca-missing' };
  }
  if (assessment.status === 'failing') {
    write(`${assessment.detail}\n`);
    return { exitCode: 1, status: 'failing' };
  }

  const { decision, installed, bundledHash } = assessment;
  if (deps.automatic && (decision.action === 'take-over' ||
      (action === 'install' && (decision.action !== 'install' || !assessment.needsApproval)))) {
    return { exitCode: 1, status: 'ok', decision };
  }
  const version = await bundledVersion(dir);
  if (action === 'status') {
    write(describeState(assessment, dir, version));
    return { exitCode: 0, status: 'ok', decision };
  }
  // Status must never redirect the worker to a different CLI installation.
  const refreshMarker = async (): Promise<void> => {
    try {
      await writePackageRootMarker(deps.packageRoot ?? PACKAGE_ROOT);
    } catch {
      /* marker is best-effort */
    }
  };
  if (decision.action === 'up-to-date') {
    await refreshMarker();
    write(`${PLUGIN_KEY} is up to date (v${version}).\n`);
    return { exitCode: 0, status: 'ok', decision };
  }
  if (action === 'update' && decision.action === 'install') {
    write(`${PLUGIN_KEY} is not installed. Run \`codemie orca-plugin install\`.\n`);
    return { exitCode: 1, status: 'ok', decision };
  }

  const runner = deps.runner as OrcaRunner;
  const versionLine = `Bundled version: v${version}\nHash: ${short(installed?.contentHash)} -> ${short(bundledHash)}\n`;

  if (decision.action === 'take-over') {
    const question =
      `${PLUGIN_KEY} is registered from ${decision.reference ?? 'an unknown source'}.\n` +
      `Re-point it to the bundled plugin at ${dir}?\n${versionLine}`;
    if (!canAsk()) {
      write(`${question}Not confirmed: run in a terminal to confirm, or pass --yes.\n`);
      return { exitCode: 1, status: 'ok', decision, declined: true };
    }
    if (!yes && !(await deps.confirm(question))) {
      write('Take-over declined; nothing changed.\n');
      return { exitCode: 0, status: 'ok', decision, declined: true };
    }
  }

  const args =
    decision.action === 'update' && !decision.repoint
      ? ['plugin', 'update', PLUGIN_KEY]
      : ['plugin', 'install', dir];
  const result = await execute(runner, args, { deps, versionLine, decision });
  if (result.exitCode === 0) await refreshMarker();
  return result;
}

async function execute(
  runner: OrcaRunner,
  args: string[],
  ctx: { deps: InstallerDeps; versionLine: string; decision: Decision },
): Promise<InstallerResult> {
  const { deps, decision } = ctx;
  const failed = (error: unknown): InstallerResult => {
    deps.write(`orca ${args.join(' ')} failed: ${error instanceof Error ? error.message : String(error)}\n`);
    return { exitCode: 1, status: 'failing', decision };
  };
  const pass = (out: { stdout: string; stderr: string }): void => {
    if (out.stdout) deps.write(out.stdout);
    if (out.stderr) deps.write(out.stderr);
  };

  let result;
  try {
    result = await runner(args);
  } catch (error) {
    return failed(error);
  }
  pass(result);
  if (result.code !== 3) return { exitCode: result.code, status: 'ok', decision };

  const approve = approveFrom(`${result.stdout}\n${result.stderr}`);
  if (!approve) {
    deps.write('Orca asked for approval but printed no --approve value; not retrying.\n');
    return { exitCode: 3, status: 'ok', decision };
  }
  if (!deps.isTTY) {
    deps.write('Approval needed: run in a terminal to confirm.\n');
    return { exitCode: 3, status: 'ok', decision, declined: true };
  }
  const question = deps.automatic
    ? `${decision.action === 'update' ? 'Update' : 'Install'} CodeMie for Orca (sessions, analytics, profiles and budgets) and approve the access listed above?\n${ctx.versionLine}`
    : `Approve the access Orca listed above?\n${ctx.versionLine}`;
  if (!(await deps.confirm(question))) {
    deps.write('Not approved; nothing changed.\n');
    return { exitCode: 3, status: 'ok', decision, declined: true };
  }
  try {
    result = await runner([...args, '--approve', approve]);
  } catch (error) {
    return failed(error);
  }
  pass(result);
  return { exitCode: result.code, status: 'ok', decision };
}
