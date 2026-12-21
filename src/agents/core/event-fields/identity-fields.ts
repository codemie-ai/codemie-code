import path from 'node:path';
import { access, lstat, readFile } from 'node:fs/promises';
import type { ProjectBindingState } from '@/utils/project-binding.js';
import { logger } from '@/utils/logger.js';
import { ConfigLoader } from '@/utils/config.js';
import { getCodemiePath } from '@/utils/paths.js';
import { resolveMainCheckout } from '@/utils/git-main-checkout.js';
import { getCurrentCliVersion } from '@/utils/cli-updater.js';
import type { OtlpHookContext } from '../OtlpAgentAdapter.js';
import { resolveHookCredentials } from '../hook-credentials.js';
import { pinProjectName, readPinnedProjectName, type PinnedProject } from '../session-project-pin.js';
import { coldStartTarget } from '@/cli/commands/proxy/cold-start-target.js';
import { readStoredDestination, type StoredDestinationRead } from '@/cli/commands/shared/analytics-collection/stored-destination.js';
import type { EvidenceRecord } from '../evidence/record-store.js';
import { launchMode } from '../evidence/routing.js';
import type { CodeMieConfigOptions } from '@/env/types.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { spoolSegment, type AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readsDaemonState } from '../destination-source.js';
import {
  resolveCodemieCliEmail,
  resolveEmailFromCredentials,
  resolveGitEmail,
  resolveIdentity,
  resolveOsUser,
} from '../identity-resolver.js';

/** Identity, project and version fields, resolved from the hook's cwd and the stored SSO credentials. Common to every event. */
export interface IdentityFields {
  user_email: string;
  developer_name: string;
  identity_source: string;
  codemie_project_name: string;
  codemie_cli_version: string;
}

/** Opt-in: the raw per-source identity candidates, which the backend ranks itself. */
export interface IdentityCandidateFields {
  git_email: string;
  codemie_cli_email: string;
  os_user: string;
}

/**
 * Identity, project and CLI version for the hook's cwd. Credentials are the SSO ones the
 * daemon will use (see `resolveHookCredentials`); without them identity falls through to
 * the git, codemie_cli and os tiers. Each of the three is resolved independently, so a failed
 * lookup yields that field's empty value only, never a dropped event and never a wider blank-out.
 * A given `eventProject` is the project as it is: nothing is looked up and no pin is read or written.
 */
export async function resolveIdentityFields(
  { cwd, sessionId, destination }: OtlpHookContext,
  record?: EvidenceRecord,
  policy: ProjectPolicy = {},
  /** The login the session was stamped with: used as is, so the events and the record name the same owner. */
  stampedCredentials?: SSOAuth,
  /** The collection's own project of every event (`CollectionPolicy.eventProject`). */
  eventProject?: string
): Promise<IdentityFields> {
  const [identityResult, projectName, version] = await Promise.all([
    resolveIdentityTier(cwd, stampedCredentials, destination),
    eventProject ?? resolveProjectName(cwd, sessionId, record, policy, destination),
    getCurrentCliVersion().catch(() => null),
  ]);
  return {
    ...identityResult,
    codemie_project_name: projectName,
    codemie_cli_version: version ?? '',
  };
}

async function resolveIdentityTier(
  cwd: string,
  stampedCredentials?: SSOAuth,
  destination?: AnalyticsDestination | null
): Promise<Pick<IdentityFields, 'user_email' | 'developer_name' | 'identity_source'>> {
  try {
    const credentials = stampedCredentials ?? (await (destination ? resolveHookCredentials({ destination }) : resolveHookCredentials()));
    const identity = await resolveIdentity(credentials, cwd);
    return {
      user_email: resolveEmailFromCredentials(credentials),
      developer_name: identity.developerName,
      identity_source: identity.identitySource,
    };
  } catch (error) {
    logger.debug(`[event-fields] identity resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    return { user_email: '', developer_name: '', identity_source: '' };
  }
}

/**
 * The project of an unstamped event: the session's analytics project (`resolveAnalyticsProject`).
 * A stamped session's record is the single source instead.
 */
async function resolveProjectName(
  cwd: string,
  sessionId: string | undefined,
  record?: EvidenceRecord,
  policy: ProjectPolicy = {},
  destination?: AnalyticsDestination | null
): Promise<string> {
  // A stamped session's durable record is the single source: event project, spool binding and
  // headers must agree, so env/pin/config are never consulted again (nor is a pin written).
  if (record) {
    return record.project ?? '';
  }
  return (await resolveAnalyticsProject(cwd, sessionId, policy, destination)).project;
}

/**
 * The CodeMie project an OTLP analytics session is attributed to, with its origin. The one source for the stamp,
 * the project of unstamped events and the work-consent default. The first of:
 * 1. the session pin (`session-project-pin.ts`), with the origin stored in it — so a resumed session, a
 *    `codemie profile switch`, a `cwd` move or a proxy restart on another profile cannot change it. A pin is bound to
 *    the stored destination it was taken under: it survives a project change on the same environment and login only,
 *    and once either differs the rest of the session takes the new destination's project (step 2);
 * 2. the stored destination's project (`proxy connect`), else — with none stored — the analytics project of the profile
 *    the proxy runs on (`coldStartTarget()` → `ConfigLoader.analyticsProjectOf`, global record only), pinned with
 *    origin `proxy`; an unreadable stored destination is a failed lookup;
 * 3. today's chain (`CODEMIE_PROJECT` → the hook's config, see `fallbackProject`), pinned with no origin.
 * A failed proxy lookup (an unreadable global config included) is not an absent project: step 3 is used for this call
 * but not pinned, and the result carries `unresolved`, so a caller that freezes the project (the evidence stamp) can
 * refuse it and a later hook retries. Without a `sessionId` nothing is read from or written to the pin. Never throws.
 *
 * A hook whose `destination` is not the background daemon's takes no step that reads the daemon: a session-proxy
 * destination's project is the session's (origin `proxy`: the project the session's proxy runs with) — and when the
 * launch profile set none, step 3 (`fallbackProject`, which reads the hook's env and config, never the daemon), unpinned;
 * a do-not-send destination has none.
 */
export async function resolveAnalyticsProject(
  cwd: string,
  sessionId: string | undefined,
  policy: ProjectPolicy = {},
  destination?: AnalyticsDestination | null
): Promise<ResolvedAnalyticsProject> {
  if (!readsDaemonState(destination)) return destinationProject(destination, cwd, policy);
  return analyticsProjectOr(sessionId, () => fallbackProject(cwd, policy));
}

/**
 * The project of a destination that is not the daemon's. The hook's destination is already the session's recorded one
 * (`OtlpAgentAdapter` reads it per session id), so it is the single source and no pin is read or written.
 */
async function destinationProject(
  destination: AnalyticsDestination | null | undefined,
  cwd: string,
  policy: ProjectPolicy
): Promise<ResolvedAnalyticsProject> {
  if (destination?.source !== 'session-proxy') return { project: '' };
  if (destination.project) return { project: destination.project, origin: 'proxy' };
  // The launch profile named no project: the chain every hook used before the destination existed, not an empty stamp.
  return { project: await fallbackProject(cwd, policy) };
}

/**
 * The same project for the legacy `/v1/metrics` gate of a managed launch (`legacy-metrics-gate.ts`), resolved at
 * SessionStart under the agent's native session id so the gate and the OTLP stamp name one project: step 3 is the
 * launcher's `CODEMIE_PROJECT` (`launchProject`), the value the stamp's chain takes in that launch.
 */
export async function resolveLaunchAnalyticsProject(
  sessionId: string | undefined,
  launchProject: string | undefined
): Promise<ResolvedAnalyticsProject> {
  return analyticsProjectOr(sessionId, async () => launchProject?.trim() ?? '');
}

/** A resolved analytics project; `unresolved`: the proxy lookup failed, so `project` is a fallback that must not be frozen. */
export type ResolvedAnalyticsProject = PinnedProject & { unresolved?: true };

async function analyticsProjectOr(
  sessionId: string | undefined,
  fallback: () => Promise<string>
): Promise<ResolvedAnalyticsProject> {
  const stored = await readStoredDestination().catch((): StoredDestinationRead => ({ kind: 'unreadable' }));
  // A pin taken under another environment or login than the stored destination's is not the session's project any more.
  const binding = stored.kind === 'stored' ? spoolSegment(stored.value) : undefined;
  const pinned = sessionId ? await readPinnedProjectName(sessionId, binding) : undefined;
  if (pinned) {
    return pinned;
  }

  const proxy = await proxyAnalyticsProject(stored);
  if (proxy.kind === 'found') {
    return sessionId ? pinProjectName(sessionId, proxy.project, 'proxy', binding) : { project: proxy.project, origin: 'proxy' };
  }

  const resolved = await fallback();
  // Pinning the fallback after a failed lookup would make a transient error the session's attribution for good
  if (proxy.kind === 'failed') return { project: resolved, unresolved: true };
  return sessionId ? pinProjectName(sessionId, resolved) : { project: resolved };
}

type ProxyAnalyticsProject = { kind: 'found'; project: string } | { kind: 'none' } | { kind: 'failed' };

/**
 * The stored destination's project, else (none stored) the analytics project of the proxy's target profile; `none` for a profile without one; `failed` for an unreadable stored destination.
 */
async function proxyAnalyticsProject(stored: StoredDestinationRead): Promise<ProxyAnalyticsProject> {
  try {
    if (stored.kind === 'unreadable') return { kind: 'failed' };
    if (stored.kind === 'stored') return stored.value.project ? { kind: 'found', project: stored.value.project } : { kind: 'none' };
    const project = await ConfigLoader.analyticsProjectOf((await coldStartTarget())?.profile);
    return project ? { kind: 'found', project } : { kind: 'none' };
  } catch (error) {
    logger.debug(`[event-fields] proxy analytics project unavailable (${errorName(error)})`);
    return { kind: 'failed' };
  }
}

/**
 * The fallback when the proxy has no analytics project. In a managed launch (and for callers without
 * `configuredWins`) `CODEMIE_PROJECT` (exported by the launcher into the agent's own process env, the same source
 * `Session.project` uses) wins when present. A native Claude/Copilot session has no launcher, so there the
 * configured project wins and a shell `CODEMIE_PROJECT` is only the fallback (see ProjectPolicy). The config is
 * the nearest `.codemie` found by walking up from `CLAUDE_PROJECT_DIR` toward the filesystem root, or the global
 * active profile; without `CLAUDE_PROJECT_DIR` (a tool other than Claude Code) it is the hook's own `cwd`, unwalked.
 */
async function fallbackProject(cwd: string, policy: ProjectPolicy): Promise<string> {
  const envProject = process.env['CODEMIE_PROJECT']?.trim();
  if (envProject && !configuredWins(policy)) {
    return envProject;
  }
  return projectFromHookConfig(await loadHookConfig(cwd, { walk: policy.walkFromCwd }), policy);
}

/**
 * Opted into by the Claude Code and Copilot hook adapters only, so a native session resolves its
 * project like the managed launcher of the same tool: the configured project wins over a shell
 * `CODEMIE_PROJECT`, and config is found from the nearest `.codemie` up from the hook's cwd (Claude
 * has `CLAUDE_PROJECT_DIR` for that already). Other adapters and callers keep the plain behavior.
 */
export interface ProjectPolicy {
  configuredWins?: boolean;
  walkFromCwd?: boolean;
}

function configuredWins(policy: ProjectPolicy): boolean {
  return policy.configuredWins === true && launchMode(process.env) === 'native';
}

/**
 * Under `configuredWins` a shell `CODEMIE_PROJECT` is only the fallback for a profile without a
 * project, and never for `own`/`none` profiles (the managed launcher strips it for those).
 */
async function projectFromHookConfig(
  hook: Awaited<ReturnType<typeof loadHookConfig>>,
  policy: ProjectPolicy
): Promise<string> {
  const configured = hook?.config.codeMieProject;
  if (configured || !configuredWins(policy)) return configured ?? '';
  const shell = process.env['CODEMIE_PROJECT']?.trim();
  if (!shell) return '';
  // The shell value is attributed only when the profile identity is confirmed; anything unknown fails closed.
  if (!hook) return withheld('hook config unavailable');
  let state: ProjectBindingState | undefined;
  try {
    state = (await ConfigLoader.resolveProfileIdentity(hook.configDir, hook.config.name)).state;
  } catch (error) {
    return withheld(`identity lookup failed (${errorName(error)})`);
  }
  // Only a profile that can carry no project of its own falls back to the shell value: own/none and anything unrecognized do not.
  if (state !== 'local' && state !== 'unowned' && state !== 'not-applicable') {
    return state === 'own' || state === 'none' ? '' : withheld('profile identity state unrecognized');
  }
  // ConfigLoader reads a malformed config file as empty, so a lookup alone cannot confirm the identity;
  // this only checks that each existing file is a readable JSON object, not its schema.
  const files = [path.join(hook.configDir, '.codemie', 'codemie-cli.config.json'), getCodemiePath('codemie-cli.config.json')];
  for (const file of files) {
    if (!(await configFileIsReadable(file))) return withheld('config file unreadable');
  }
  return shell;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'error';
}

function withheld(reason: string): string {
  logger.debug(`[event-fields] shell CODEMIE_PROJECT not attributed: ${reason}`);
  return '';
}

/** A missing file is fine (no such scope); an existing one must be a JSON object. */
async function configFileIsReadable(file: string): Promise<boolean> {
  try {
    const value: unknown = JSON.parse(await readFile(file, 'utf-8'));
    return typeof value === 'object' && value !== null && !Array.isArray(value);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function isGlobalConfigFile(dir: string): boolean {
  const norm = (p: string): string => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
  return norm(path.join(dir, '.codemie', 'codemie-cli.config.json')) === norm(getCodemiePath('codemie-cli.config.json'));
}

/** The profile config the hook resolves for `cwd` (same walk as the project lookup); undefined on failure. */
export async function loadHookConfig(
  cwd: string,
  opts: { fromCwd?: boolean; profile?: string; walk?: boolean } = {}
): Promise<{ config: CodeMieConfigOptions; configDir: string } | undefined> {
  // `fromCwd`: walk up from the hook's own cwd instead of the session's fixed project dir (used to notice a folder change).
  // `walk` (Copilot) always starts at the hook's own cwd, even when a parent Claude Code process left CLAUDE_PROJECT_DIR behind.
  const start = opts.fromCwd || opts.walk ? cwd : process.env['CLAUDE_PROJECT_DIR']?.trim() || undefined;
  try {
    const configDir = start ? await findNearestConfigDir(start) : cwd;
    // `.env` stays where it always was: the hook's cwd when `walk` found the config dir, else the config dir.
    const envDir = opts.walk ? cwd : configDir;
    // A managed launch exports the profile it was started with (`--profile X` included); it, not the
    // globally active profile, selects hook config, routing proof and project. Native has no such export.
    const launched = launchMode(process.env) === 'managed' ? process.env['CODEMIE_PROFILE_NAME']?.trim() : undefined;
    const profileName = opts.profile || launched || (await ConfigLoader.getActiveProfileName(configDir));
    const selection = profileName ? { name: profileName } : undefined;
    const config = envDir === configDir
      ? await ConfigLoader.load(configDir, selection)
      : await ConfigLoader.load(configDir, selection, envDir);
    return { config, configDir };
  } catch (error) {
    logger.debug(`[event-fields] hook config unavailable (${errorName(error)})`);
    return undefined;
  }
}

/** The project the hook's current cwd resolves to, ignoring the session pin: `CODEMIE_PROJECT` wins, else the config found from cwd. */
export async function resolveProjectAtCwd(cwd: string, profile?: string, policy: ProjectPolicy = {}): Promise<string> {
  const envProject = process.env['CODEMIE_PROJECT']?.trim();
  if (envProject && !configuredWins(policy)) return envProject;
  return projectFromHookConfig(await loadHookConfig(cwd, { fromCwd: true, profile, walk: policy.walkFromCwd }), policy);
}

/**
 * The nearest ancestor (inclusive) holding a `.git` marker: a directory in a normal repo, a file in a linked
 * worktree (the marker is only detected, Git metadata is not validated). Only a definite absence continues
 * upward; any other filesystem error (e.g. an unreadable marker) means the boundary is unknown and yields
 * `undefined`, so the caller stays at the launch dir instead of reaching into a containing worktree.
 */
async function gitWorktreeRoot(startDir: string): Promise<string | undefined> {
  let dir = startDir;
  for (;;) {
    try {
      await lstat(path.join(dir, '.git'));
      return dir;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        logger.debug(`[event-fields] git boundary unknown (${code ?? errorName(error)}): config lookup stays at the launch dir`);
        return undefined;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return undefined;
      dir = parent;
    }
  }
}

/**
 * The local `.codemie` config dir for `startDir`: `startDir` itself when it has one, else the nearest ancestor
 * that has one up to and including the Git worktree root. The walk never leaves the worktree, and outside a
 * worktree only `startDir` is considered, so a config planted in a parent or shared directory is never picked up.
 * `startDir` itself is returned when none qualifies. An ancestor whose `.codemie` config is the global config file
 * is not a local override.
 */
export async function findNearestConfigDir(startDir: string): Promise<string> {
  const root = await gitWorktreeRoot(startDir);
  let dir = startDir;
  for (;;) {
    if (await ConfigLoader.hasLocalConfig(dir) && (dir === startDir || !isGlobalConfigFile(dir))) {
      return dir;
    }
    if (dir === root || !root) return startDir;
    dir = path.dirname(dir);
  }
}

/** Where the prompt-reduction setting of a directory is read; passed as it is to `isReductionOn`. */
export interface ReductionScope {
  configDirs: string[];
  /** The directory is in a linked worktree whose main checkout could not be found, so its setting could not be read. */
  projectUnknown: boolean;
}

/**
 * Every directory holding a project config from `startDir` up to the git worktree root, nearest first. A nested
 * `.codemie` (a monorepo package with its own profile) must not shadow the repository's own settings, so a setting
 * that is "on if any layer is on" reads all of them. `configDirs` is `[startDir]` when none is found.
 *
 * Only for the prompt-reduction setting, which a config can turn on but never off: outside a git worktree (or when
 * the boundary is unknown) the walk continues to the filesystem root, so an opted-in non-git project is seen from
 * its subfolders. A config planted in a parent directory can only add reduction, never weaken it. Profile and
 * identity lookups use `findNearestConfigDir`, which keeps the worktree boundary.
 *
 * A linked git worktree also sees its main checkout's project config, because the main checkout's file may be
 * git-ignored or uncommitted and so never reaches the worktree. Each directory walked inside the worktree is paired
 * with its counterpart in the main checkout (`worktree/pkg` with `main/pkg`), and a counterpart is appended (nearest
 * first, after the worktree's own dirs, once) when it holds a project config or may hold one it cannot read, so the
 * reader fails closed there. A bare repository has no checkout to pair with, so only the folder that holds it is
 * added. When the main checkout cannot be found, `projectUnknown` tells the reader so.
 */
export async function findReductionScope(startDir: string): Promise<ReductionScope> {
  const root = await gitWorktreeRoot(startDir);
  const dirs: string[] = [];
  const walked: string[] = [];
  let dir = startDir;
  for (;;) {
    walked.push(dir);
    if (await ConfigLoader.hasLocalConfig(dir) && (dir === startDir || !isGlobalConfigFile(dir))) {
      dirs.push(dir);
    }
    if (dir === root) break;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  const result = dirs.length > 0 ? dirs : [startDir];
  if (!root) return { configDirs: result, projectUnknown: false };
  const main = await resolveMainCheckout(root);
  const counterparts = main.kind === 'checkout'
    ? walked.map((walkedDir) => path.join(main.dir, path.relative(root, walkedDir)))
    : main.kind === 'bare' ? [main.dir] : [];
  for (const counterpart of counterparts) {
    if (result.includes(counterpart) || isGlobalConfigFile(counterpart)) continue;
    if (await mayHaveProjectConfig(counterpart)) result.push(counterpart);
  }
  return { configDirs: result, projectUnknown: main.kind === 'unknown' };
}

/** A project config that exists, or whose presence cannot be told (anything but ENOENT/ENOTDIR): the reader decides. */
async function mayHaveProjectConfig(dir: string): Promise<boolean> {
  try {
    await access(path.join(dir, '.codemie', 'codemie-cli.config.json'));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    return code !== 'ENOENT' && code !== 'ENOTDIR';
  }
}

/**
 * Each identity source on its own, with no ranking and no `user.name` fallback for git,
 * so `git_email` is always a real email. Never throws.
 */
export async function resolveIdentityCandidateFields({ cwd }: OtlpHookContext): Promise<IdentityCandidateFields> {
  try {
    const [gitEmail, codemieCliEmail] = await Promise.all([resolveGitEmail(cwd), resolveCodemieCliEmail()]);
    return { git_email: gitEmail, codemie_cli_email: codemieCliEmail, os_user: resolveOsUser() };
  } catch (error) {
    logger.debug(`[event-fields] identity candidate resolution failed: ${error instanceof Error ? error.message : String(error)}`);
    return { git_email: '', codemie_cli_email: '', os_user: '' };
  }
}
