/**
 * The local folder of `codemie analytics sync install`: the question over a CodeMie destination, the proxy
 * applications given back their own login, and the conclusion of the local plan.
 */
import { getErrorMessage } from '@/utils/errors.js';
import { plannedAppLines, type RouteCheck } from '../../proxy/disconnect-orchestrator.js';
import { codemieDestination, type CodemieDestination } from './destination.js';
import { LEAD_INSTALL_LINE } from './local-hint.js';
import {
  anyClientCanBeSetUp,
  clientLines,
  LocalPlanUndoError,
  localModeText,
  memberFound,
  runLocalPlan,
  type LocalPlanOptions,
  type LocalPlanRun,
} from './local-plan.js';
import { readBackgroundChoice, unreadableRecordText, type BackgroundChoice } from './stored-destination.js';

/**
 * A proxy client whose config points at the daemon: listed before the question, given back its own login on yes, then
 * asked again whether it still is.
 */
export interface ProxyApp {
  label: string;
  check: RouteCheck;
  disconnect(): Promise<void>;
  isConnected(): Promise<boolean>;
}

/** The proxy clients `proxy disconnect` gives back their own login, in its table's order. */
const PROXY_CLIENT_IDS = [
  'claude-desktop', 'vscode-claude-code', 'vscode-claude-code-insiders', 'codex-desktop', 'vscode', 'vscode-insiders', 'omp',
];

/** Every proxy client whose config points at the daemon; a check that throws counts as one, listed as not checked. */
async function routedProxyApps(): Promise<ProxyApp[]> {
  const { CLIENT_TARGETS } = await import('../../proxy/client-targets.js');
  const apps: ProxyApp[] = [];
  for (const target of CLIENT_TARGETS.filter((entry) => PROXY_CLIENT_IDS.includes(entry.id))) {
    const disconnect = target.disconnect;
    if (!disconnect) continue;
    let check: RouteCheck | null;
    try {
      check = (await target.isConnected()) ? 'routed' : null;
    } catch {
      check = 'unchecked';
    }
    if (check) apps.push({ label: target.label, check, disconnect, isConnected: () => target.isConnected() });
  }
  return apps;
}

/** A `y/N` question, No by default. */
export async function confirmNo(question: string): Promise<boolean> {
  const inquirer = (await import('inquirer')).default;
  const { answer } = await inquirer.prompt<{ answer: boolean }>([{ type: 'confirm', name: 'answer', message: question, default: false }]);
  return answer === true;
}

export interface LocalFolderDeps {
  readChoice(): Promise<BackgroundChoice>;
  destination(choice: BackgroundChoice): Promise<CodemieDestination | null>;
  isTTY: boolean;
  print(line: string): void;
  confirm(question: string): Promise<boolean>;
  anyClientCanBeSetUp(): Promise<boolean>;
  proxyApps(): Promise<ProxyApp[]>;
  runPlan(opts: Pick<LocalPlanOptions, 'replace'>): Promise<LocalPlanRun>;
}

/**
 * What the install does about the local folder: `local` — the plan ran, its summary, its undo for a failed job
 * replace; `json` — the JSON-report job alone, with the lines that say why, and exit code 1 when an application kept
 * its route; `failed` — the machine was local already and the plan set no client up: nothing changed; or the plan's
 * undo rejected. `givenBack` — the line naming the applications already given back their own login, also in the
 * summary, for a job that cannot be registered after this step.
 */
export type LocalFolderOutcome =
  | { kind: 'local'; summary: string[]; givenBack?: string; undo(): Promise<void> }
  | { kind: 'json'; summary: string[]; givenBack?: string; exitCode?: 1 }
  | { kind: 'failed'; lines: string[] };

const NO_CLIENT = 'no supported client could be set up (Claude Code, Copilot CLI, Copilot Chat)';

/** The line naming the applications given back their own login; none when there are none. */
function givenBackLine(givenBack: string[]): string | undefined {
  return givenBack.length > 0 ? `Given back their own login: ${givenBack.join(', ')}` : undefined;
}

/** `outcome` with the given-back line at the end of its summary and on its own. */
function withGivenBack<T extends Exclude<LocalFolderOutcome, { kind: 'failed' }>>(outcome: T, givenBack: string[]): T {
  const line = givenBackLine(givenBack);
  return line === undefined ? outcome : { ...outcome, summary: [...outcome.summary, `  ${line}`], givenBack: line };
}

/** How a CodeMie destination is named: the stored project and its environment, else the profile and its target. */
function destinationText(destination: CodemieDestination): { name: string; environment: string } {
  return destination.kind === 'project'
    ? { name: `project \`${destination.project}\``, environment: destination.environmentUrl }
    : { name: `profile \`${destination.profile}\``, environment: destination.targetUrl || 'not running' };
}

/**
 * Runs the plan and concludes it: a client set up → `local`; none on a machine that was local already → undone and
 * `failed`; none, or a plan failure, on one that was not → undone and `json`, the summary naming the applications
 * already given back their own login. An undo that rejects — the plan's own or the one run here — is `failed` on any
 * machine: what the plan changed is not known to be put back.
 */
async function concludePlan(deps: LocalFolderDeps, wasLocal: boolean, replace: boolean, givenBack: string[]): Promise<LocalFolderOutcome> {
  let run: LocalPlanRun;
  try {
    run = await deps.runPlan({ replace });
  } catch (error) {
    const reason = getErrorMessage(error);
    if (wasLocal || error instanceof LocalPlanUndoError) return { kind: 'failed', lines: [`Install failed: ${reason}`] };
    return withGivenBack({ kind: 'json', summary: [`  Local folder:     not turned on — ${reason}; the JSON report is delivered`] }, givenBack);
  }
  if (run.clients.some((outcome) => outcome.state === 'done')) {
    return withGivenBack({ kind: 'local', summary: [`  Mode:             ${localModeText()}`, ...clientLines(run.clients)], undo: run.undo }, givenBack);
  }
  try {
    await run.undo();
  } catch (error) {
    return { kind: 'failed', lines: [`Install failed: ${NO_CLIENT}; ${getErrorMessage(error)}`, ...clientLines(run.clients)] };
  }
  if (wasLocal) return { kind: 'failed', lines: [`Install failed: ${NO_CLIENT}.`, ...clientLines(run.clients)] };
  return withGivenBack(
    { kind: 'json', summary: [`  Local folder:     not turned on — ${NO_CLIENT}; the JSON report is delivered`, ...clientLines(run.clients)] },
    givenBack
  );
}

/**
 * The local folder of `codemie analytics sync install`. A machine whose record is the local folder runs the plan again
 * with no question; an unreadable record runs none: the JSON-report job and the writers' refusal. Else, with no CodeMie destination, the plan runs. With one: no terminal → the JSON-report job and
 * one line; no client that can be set up → the JSON-report job, no question, nothing of the proxy changed; else the
 * replacement is shown and asked (`y/N`) — yes gives the proxy clients back their own login, each asked again after
 * its disconnect: one still connected, or whose route cannot be checked, stops the replacement (the JSON-report job, exit code 1); else the plan runs,
 * whose lock hold stops the profile's daemon and removes the connection record; no → the JSON-report job.
 */
export async function installLocalFolder(deps: LocalFolderDeps): Promise<LocalFolderOutcome> {
  const choice = await deps.readChoice();
  if (choice.kind === 'local-folder') return concludePlan(deps, true, false, []);
  if (choice.kind === 'unreadable') return { kind: 'json', summary: [`  Local folder:     not turned on — ${unreadableRecordText()}`] };
  const destination = await deps.destination(choice);
  if (destination === null) return concludePlan(deps, false, false, []);
  const { name, environment } = destinationText(destination);
  if (!deps.isTTY) {
    return {
      kind: 'json',
      summary: [`Local folder not turned on: the background proxy sends to ${name}. To replace it, run ${LEAD_INSTALL_LINE} in a terminal.`],
    };
  }
  if (!(await deps.anyClientCanBeSetUp())) {
    return { kind: 'json', summary: [`  Local folder:     not turned on — ${NO_CLIENT}; the background proxy still sends to ${name}`] };
  }
  const apps = await deps.proxyApps();
  deps.print(`The local folder replaces ${name} (\`${environment}\`).`);
  if (apps.length > 0) for (const line of plannedAppLines(apps)) deps.print(line);
  deps.print(`What the proxy has not sent to ${name} yet is sent only by a CodeMie launcher on that login.`);
  if (!(await deps.confirm('Replace it with the local folder?'))) {
    return { kind: 'json', summary: [`  Local folder:     not turned on — the background proxy still sends to ${name}`] };
  }
  const givenBack: string[] = [];
  const stopped = (why: string): LocalFolderOutcome =>
    withGivenBack({ kind: 'json', exitCode: 1, summary: [`  Local folder:     not turned on — ${why}; the background proxy still sends to ${name}`] }, givenBack);
  for (const app of apps) {
    // A disconnect reports its failure on its own and answers nothing: the check after it is what tells.
    await app.disconnect();
    let connected: boolean;
    try {
      connected = await app.isConnected();
    } catch (error) {
      return stopped(`${app.label}'s CodeMie proxy route could not be checked (${getErrorMessage(error)})`);
    }
    if (connected) return stopped(`${app.label} kept its CodeMie proxy route`);
    givenBack.push(app.label);
  }
  return concludePlan(deps, false, true, givenBack);
}

/** The real dependencies of `installLocalFolder`. */
export function realLocalFolderDeps(print: (line: string) => void): LocalFolderDeps {
  return {
    readChoice: readBackgroundChoice,
    destination: codemieDestination,
    isTTY: Boolean(process.stdin.isTTY),
    print,
    confirm: confirmNo,
    anyClientCanBeSetUp: () => anyClientCanBeSetUp(memberFound),
    proxyApps: routedProxyApps,
    runPlan: ({ replace }) => runLocalPlan({ replace, startDaemon: true, found: memberFound }),
  };
}
