import { Command } from 'commander';
import chalk from 'chalk';
import type { SkillDetail, SkillListItem } from 'codemie-sdk';
import { logger } from '@/utils/logger.js';
import { ConfigLoader } from '@/utils/config.js';
import { getAuthenticatedClient } from '@/utils/auth.js';
import { createSkillDataFetcher } from './data.js';
import { promptSkillSelection } from './selection/index.js';
import { determineChanges, registerSkill, resolveMissingSkills, SKILL_REGISTRATION_MERGE, unregisterSkill } from './helpers.js';
import { ACTION_TYPE } from './constants.js';
import {
  enableVerboseLogging,
  handleSetupError,
  persistPartialWrites,
  registerAllOrAbort,
} from '@/cli/commands/shared/helpers.js';
import { promptStorageScope } from '@/cli/commands/shared/prompts/storage-scope.js';
import { SHARED_MESSAGES } from '@/cli/commands/shared/constants.js';
import {
  AGENT_TARGET_OPTION_DESCRIPTION,
  resolveAgentSetupTargets,
  formatAgentSetupTarget,
  type AgentSetupTarget,
  type TargetAgent,
} from '@/cli/commands/shared/agent-targets.js';
import {
  isHeadlessMode,
  requireFlag,
  parseScopeFlag,
  assertLocalScopeAvailable,
  parseListFlag,
  partitionRegisteredByRequest,
  resolveHeadlessAgentTarget,
} from '@/cli/commands/shared/headless.js';
import { resolveIdentifiers } from '@/cli/commands/shared/identifier-resolution.js';
import { missingTargets, RegistrationList } from '@/cli/commands/shared/registration-targets.js';
import { registeredFor, sharedTargets } from '@/utils/skill-registrations.js';
import { RegistrationItemNotFoundError } from '@/utils/errors.js';
import { StorageScope, type CodemieSkill } from '@/env/types.js';

export type { CodemieSkill };

export interface SetupCommandOptions {
  profile?: string;
  agent?: string;
  verbose?: boolean;
  skill?: string;
  scope?: string;
  yes?: boolean;
}

export function createSkillsSetupCommand(hostAgent?: TargetAgent): Command {
  const command = new Command('setup');

  command
    .description('Manage CodeMie platform skills (view, register, unregister)')
    .option('--profile <name>', 'Profile to use')
    .option('--agent <agents>', AGENT_TARGET_OPTION_DESCRIPTION)
    .option('--skill <ids>', 'Skill identifier(s) to register, comma-separated (id or exact name); enables non-interactive mode')
    .option('--scope <scope>', 'Storage scope for non-interactive registration: global or local')
    .option('-y, --yes', 'Run non-interactively; requires --skill, --scope and --agent')
    .option('-v, --verbose', 'Enable verbose debug output')
    .action(async (options: SetupCommandOptions) => {
      if (options.verbose) {
        enableVerboseLogging();
      }

      try {
        await setupSkills(options, hostAgent);
      } catch (error: unknown) {
        handleSetupError(error, 'setup skills');
      }
    });

  return command;
}

async function showDisclaimer(): Promise<boolean> {
  const ANSI = {
    CLEAR_SCREEN: '\x1B[2J\x1B[H',
    SHOW_CURSOR: '\x1B[?25h',
  } as const;

  const KEY = {
    ENTER: '\r',
    ESC: '\x1B',
    CTRL_C: '\x03',
  } as const;

  const lines = [
    '',
    chalk.yellow('  ⚠  Skills are installed without tools or MCP servers.'),
    '',
    chalk.white('  If you need tools or MCP servers with your skill:'),
    chalk.white('  1. Go to ') + chalk.cyan('https://codemie.lab.epam.com/assistants'),
    chalk.white('  2. Create an assistant and attach your skill to it'),
    chalk.white('  3. Run: ') + chalk.cyan('codemie assistants setup') + chalk.white(' to install the assistant as a skill'),
    '',
    chalk.dim('  Press Enter to continue  ·  Ctrl+C to exit'),
    '',
  ];

  process.stdout.write(lines.join('\n'));

  return new Promise((resolve) => {
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');

    function cleanup() {
      process.stdin.setRawMode(false);
      process.stdin.pause();
      process.stdin.removeAllListeners('data');
      process.stdout.write(ANSI.SHOW_CURSOR + ANSI.CLEAR_SCREEN);
    }

    process.stdin.on('data', (key: string) => {
      if (key === KEY.ENTER) {
        cleanup();
        resolve(true);
      } else if (key === KEY.ESC || key === KEY.CTRL_C) {
        cleanup();
        resolve(false);
      }
    });
  });
}

async function setupSkills(options: SetupCommandOptions, hostAgent?: TargetAgent): Promise<void> {
  if (isHeadlessMode(options, process.stdin.isTTY === true)) {
    return setupSkillsHeadless(options, hostAgent);
  }

  const profileName = options.profile ?? await ConfigLoader.getActiveProfileName() ?? 'default';
  const workingDir = process.cwd();

  const proceed = await showDisclaimer();
  if (!proceed) {
    console.log(chalk.dim('\nNo changes made.\n'));
    return;
  }

  const storageScope = await promptStorageScope({
    title: 'Where would you like to save skills configuration?',
    localNote: 'Project-scoped skills will override global ones for this repository.',
    localAvailable: await ConfigLoader.hasLocalScope(workingDir),
  });
  const target = await resolveAgentSetupTargets(options.agent, hostAgent);

  const config = await ConfigLoader.load(workingDir, { name: profileName });
  const client = await getAuthenticatedClient(config);
  const scopeSkills = await ConfigLoader.loadSkillsByScope(storageScope, workingDir, profileName);
  // Only the agents being set up decide what counts as registered: a skill another agent has is
  // offered again, and deselecting it here leaves that agent's copy alone.
  const registeredSkills: CodemieSkill[] = registeredFor(scopeSkills, target);

  const { selectedIds, action } = await promptSkillSelection(registeredSkills, client);

  if (action === ACTION_TYPE.CANCEL) {
    console.log(chalk.dim('\nNo changes made.\n'));
    return;
  }

  const fetcher = createSkillDataFetcher({ client, registeredSkills });
  const { found: selectedSkills, missing } = await fetcher.fetchSkillsByIds(selectedIds, registeredSkills);
  const staleSkills = resolveMissingSkills(missing, registeredSkills);
  for (const entry of staleSkills) {
    console.log(chalk.yellow(SHARED_MESSAGES.WARNING_STALE_REGISTRATION('skill', entry.name, entry.id)));
  }

  const { toRegister, toUnregister } = determineChanges(selectedIds, selectedSkills, registeredSkills);
  const selectedSet = new Set(selectedIds);
  // A kept skill that only some of the agents being set up have is written for the others.
  const toComplete = registeredSkills.filter(
    s => selectedSet.has(s.id) && missingTargets(s, target).length > 0 && selectedSkills.some(found => found.id === s.id)
  );
  const writes: SkillWrite[] = [
    ...toRegister.map(skill => ({ id: skill.id, name: skill.name, agents: target })),
    ...toComplete.map(skill => ({ id: skill.id, name: skill.name, agents: missingTargets(skill, target) })),
  ];

  if (writes.length === 0 && toUnregister.length === 0) {
    console.log(chalk.yellow('\nNo changes to apply.\n'));
    return;
  }

  // Pre-flight: fetchSkillsByIds already read every selected skill's details, so
  // any unreadable one has aborted the run before the first write.
  const details = new Map(selectedSkills.map(skill => [skill.id, skill]));
  const list = new RegistrationList(scopeSkills, SKILL_REGISTRATION_MERGE);

  for (const skill of toUnregister) {
    const agents = sharedTargets(skill, target);
    await unregisterSkill(skill, storageScope, workingDir, agents);
    list.removed(skill, agents);
  }

  await registerAndSaveSkills({
    writes,
    details,
    list,
    unregisteredCount: toUnregister.length,
    scope: storageScope,
    workingDir,
    target,
  });
}

/** One skill to write, and the agents to write it for. */
interface SkillWrite {
  id: string;
  name: string;
  agents: AgentSetupTarget;
}

interface RegisterAndSaveParams {
  writes: SkillWrite[];
  details: Map<string, SkillDetail>;
  /** The saved registrations of the scope, with what this run already removed. */
  list: RegistrationList<CodemieSkill>;
  unregisteredCount: number;
  scope: StorageScope;
  workingDir: string;
  target: AgentSetupTarget;
}

/**
 * Writes the selected skills from their pre-fetched details and saves the config,
 * including when the batch aborts partway: whatever reached disk is recorded before
 * the error propagates, so the config never claims less than what exists.
 */
async function registerAndSaveSkills(params: RegisterAndSaveParams): Promise<void> {
  const { writes, details, list, scope, workingDir, target } = params;
  const save = (items: CodemieSkill[]): Promise<void> =>
    ConfigLoader.saveSkillsToProjectConfig(workingDir, scope, items);

  try {
    const newlyRegistered = await registerAllOrAbort(
      writes,
      (write) => write.name,
      async (write) => {
        const registration = await registerSkill(requireSkillDetail(details, write.id), scope, workingDir, write.agents);
        list.added(registration);
        return registration;
      }
    );

    await save(list.items);
    printSkillsSummary(newlyRegistered.length, params.unregisteredCount, scope, workingDir, target);
  } catch (error) {
    await persistPartialWrites(list, save);
    throw error;
  }
}

/**
 * Fetches the detail payload of every skill that is about to be written. This is the
 * call that proves the caller can actually read the skill, so it runs for the whole
 * batch up front: inside the write loop, a 403 on the last skill would abort only
 * after earlier artifacts had already been written.
 */
async function prefetchSkillDetails(
  skills: SkillListItem[],
  fetcher: ReturnType<typeof createSkillDataFetcher>
): Promise<Map<string, SkillDetail>> {
  const details = new Map<string, SkillDetail>();

  for (const skill of skills) {
    details.set(skill.id, await fetcher.fetchSkillById(skill.id));
  }

  return details;
}

function requireSkillDetail(details: Map<string, SkillDetail>, id: string): SkillDetail {
  const detail = details.get(id);

  if (!detail) {
    throw new RegistrationItemNotFoundError('skill', id);
  }

  return detail;
}

function printSkillsSummary(
  registeredCount: number,
  unregisteredCount: number,
  scope: StorageScope,
  workingDir: string,
  target: AgentSetupTarget
): void {
  const configLocation = ConfigLoader.getConfigLocationLabel(scope, workingDir);

  console.log('');
  if (registeredCount > 0) {
    console.log(chalk.green(`✓ Registered ${registeredCount} skill(s)`));
  }
  if (unregisteredCount > 0) {
    console.log(chalk.yellow(`○ Unregistered ${unregisteredCount} skill(s)`));
  }
  console.log(chalk.dim(`\nSkills saved to: ${configLocation}`));
  console.log(chalk.dim(`Skills are available for ${formatAgentSetupTarget(target)}.\n`));
}

/**
 * Prints the same "skills have no tools/MCP servers" notice as the interactive
 * `showDisclaimer()`, minus the ANSI screen control and the Enter/Ctrl+C prompt.
 * Headless mode treats this as informational only, never a consent gate: it is
 * printed through `console.log` and execution continues without reading stdin.
 */
function printSkillsNotice(): void {
  console.log('');
  console.log(chalk.yellow('  ⚠  Skills are installed without tools or MCP servers.'));
  console.log('');
  console.log(chalk.white('  If you need tools or MCP servers with your skill:'));
  console.log(chalk.white('  1. Go to ') + chalk.cyan('https://codemie.lab.epam.com/assistants'));
  console.log(chalk.white('  2. Create an assistant and attach your skill to it'));
  console.log(chalk.white('  3. Run: ') + chalk.cyan('codemie assistants setup') + chalk.white(' to install the assistant as a skill'));
  console.log('');
}

/**
 * Non-interactive branch of `codemie setup skills`. Every prompt (skill
 * selection, storage scope, agent target detection/selection, the disclaimer's
 * Enter gate) is skipped in favour of flags, validated up front so an invalid
 * or missing flag, or an unresolvable identifier, aborts before any network
 * call or write happens.
 */
export async function setupSkillsHeadless(options: SetupCommandOptions, hostAgent?: TargetAgent): Promise<void> {
  const profileName = options.profile ?? await ConfigLoader.getActiveProfileName() ?? 'default';
  const workingDir = process.cwd();
  logger.debug('Setting up skills (headless)', { profileName, options, hostAgent });

  const { identifiers, storageScope, target } = parseHeadlessSkillFlags(options, hostAgent);
  await assertLocalScopeAvailable(storageScope, workingDir);

  printSkillsNotice();

  const config = await ConfigLoader.load(workingDir, { name: profileName });
  const client = await getAuthenticatedClient(config, { nonInteractive: true });
  const registeredSkills = await ConfigLoader.loadSkillsByScope(storageScope, workingDir, profileName);

  const fetcher = createSkillDataFetcher({ client, registeredSkills });
  const catalog = await fetcher.fetchAllVisibleSkills();

  const resolvedSkills = resolveIdentifiers('skill', identifiers, catalog);
  const selectedIds = Array.from(new Set(resolvedSkills.map(skill => skill.id)));
  const { inScope } = partitionRegisteredByRequest(registeredSkills, selectedIds);

  // Headless registration is purely additive: every already-registered skill the
  // request does not name, and every agent it does not name, keeps its registration.
  const list = new RegistrationList(registeredSkills, SKILL_REGISTRATION_MERGE);
  const save = (items: CodemieSkill[]): Promise<void> =>
    ConfigLoader.saveSkillsToProjectConfig(workingDir, storageScope, items);

  try {
    const { newlyRegistered, unregistered } = await applySkillChanges(
      { selectedIds, catalog, registeredSkills: inScope, scope: storageScope, workingDir, target, fetcher },
      list
    );

    if (newlyRegistered.length === 0 && unregistered.length === 0) {
      return;
    }

    await save(list.items);
    printSkillsSummary(newlyRegistered.length, unregistered.length, storageScope, workingDir, target);
  } catch (error) {
    await persistPartialWrites(list, save);
    throw error;
  }
}

interface HeadlessSkillFlags {
  identifiers: string[];
  storageScope: StorageScope;
  target: AgentSetupTarget;
}

/**
 * Validates and parses every headless input before any network call or write, so a
 * missing or invalid flag aborts with an error naming it. `--agent` may come from
 * the hosting agent (`codemie-<agent> setup skills`); nothing else is inferred.
 */
function parseHeadlessSkillFlags(
  options: SetupCommandOptions,
  hostAgent?: TargetAgent
): HeadlessSkillFlags {
  return {
    identifiers: parseListFlag(requireFlag(options.skill, '--skill')),
    storageScope: parseScopeFlag(requireFlag(options.scope, '--scope')),
    target: resolveHeadlessAgentTarget(options.agent, hostAgent),
  };
}

interface ApplySkillChangesResult {
  newlyRegistered: CodemieSkill[];
  unregistered: CodemieSkill[];
}

interface ApplySkillChangesParams {
  selectedIds: string[];
  catalog: SkillListItem[];
  registeredSkills: CodemieSkill[];
  scope: StorageScope;
  workingDir: string;
  target: AgentSetupTarget;
  fetcher: ReturnType<typeof createSkillDataFetcher>;
}

async function applySkillChanges(
  params: ApplySkillChangesParams,
  /** Records each write and removal as it reaches disk, so a caller can record a partial batch. */
  list: RegistrationList<CodemieSkill>
): Promise<ApplySkillChangesResult> {
  const { selectedIds, catalog, registeredSkills, scope, workingDir, target, fetcher } = params;
  const { toRegister, toUnregister } = determineChanges(selectedIds, catalog, registeredSkills);
  const selectedSet = new Set(selectedIds);
  const toReregister = registeredSkills.filter(s => selectedSet.has(s.id));

  if (toRegister.length === 0 && toUnregister.length === 0 && toReregister.length === 0) {
    console.log(chalk.yellow('\nNo changes to apply.\n'));
    return { newlyRegistered: [], unregistered: [] };
  }

  const allToRegister = [...toRegister, ...getFullSkills(toReregister, catalog)];

  // Pre-flight: prove every skill is readable before the first artifact is written,
  // and before any existing registration is removed.
  const details = await prefetchSkillDetails(allToRegister, fetcher);

  for (const skill of toUnregister) {
    const agents = sharedTargets(skill, target);
    await unregisterSkill(skill, scope, workingDir, agents);
    list.removed(skill, agents);
  }

  const previousById = new Map(toReregister.map(skill => [skill.id, skill]));

  const newlyRegistered = await registerAllOrAbort(
    allToRegister,
    (skill) => skill.name,
    (skill) => writeOneSkill(skill, {
      details,
      previous: previousById.get(skill.id),
      scope,
      workingDir,
      target,
      list,
    })
  );

  return { newlyRegistered, unregistered: toUnregister };
}

interface WriteSkillContext {
  details: Map<string, SkillDetail>;
  /** The existing registration this write replaces, when the skill is being re-registered. */
  previous?: CodemieSkill;
  scope: StorageScope;
  workingDir: string;
  target: AgentSetupTarget;
  list: RegistrationList<CodemieSkill>;
}

async function writeOneSkill(skill: SkillListItem, context: WriteSkillContext): Promise<CodemieSkill> {
  const { details, previous, scope, workingDir, target, list } = context;

  // A re-registration removes its previous artifacts immediately before the
  // replacement is written, never up front for the whole batch: an earlier
  // failure would otherwise leave a working skill deleted and unwritten.
  const previousAgents = previous ? sharedTargets(previous, target) : [];
  if (previous && previousAgents.length > 0) {
    await unregisterSkill(previous, scope, workingDir, previousAgents);
    list.removed(previous, previousAgents);
  }

  const registration = await registerSkill(requireSkillDetail(details, skill.id), scope, workingDir, target);
  list.added(registration);

  return registration;
}

function getFullSkills(skills: CodemieSkill[], catalog: SkillListItem[]): SkillListItem[] {
  const byId = new Map(catalog.map(item => [item.id, item]));
  return skills
    .map(skill => byId.get(skill.id))
    .filter((item): item is SkillListItem => item !== undefined);
}
