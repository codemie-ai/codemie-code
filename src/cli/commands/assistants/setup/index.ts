import { Command } from 'commander';
import chalk from 'chalk';
import type { Assistant, AssistantBase } from 'codemie-sdk';
import { logger } from '@/utils/logger.js';
import { ConfigLoader, loadRegisteredAssistants } from '@/utils/config.js';
import { StorageScope } from '@/env/types.js';
import type { CodemieAssistant } from '@/env/types.js';
import { MESSAGES, ACTIONS } from '@/cli/commands/assistants/constants.js';
import { SHARED_MESSAGES } from '@/cli/commands/shared/constants.js';
import { getAuthenticatedClient } from '@/utils/auth.js';
import { promptAssistantSelection } from '@/cli/commands/assistants/setup/selection/index.js';
import {
  ASSISTANT_REGISTRATION_MERGE,
  determineChanges,
  registerAssistant,
  resolveMissingAssistants,
  unregisterAssistant,
} from '@/cli/commands/assistants/setup/helpers.js';
import { createDataFetcher } from '@/cli/commands/assistants/setup/data.js';
import { promptModeSelection, CONFIGURATION_CHOICE } from '@/cli/commands/assistants/setup/configuration/index.js';
import { promptManualConfiguration } from '@/cli/commands/assistants/setup/manualConfiguration/index.js';
import type { RegistrationMode } from '@/cli/commands/assistants/setup/manualConfiguration/types.js';
import { REGISTRATION_MODE } from '@/cli/commands/assistants/setup/manualConfiguration/constants.js';
import { displaySummary } from '@/cli/commands/assistants/setup/summary/index.js';
import { ACTION_TYPE } from '@/cli/commands/assistants/setup/constants.js';
import {
  enableVerboseLogging,
  handleSetupError,
  persistPartialWrites,
  registerAllOrAbort,
} from '@/cli/commands/shared/helpers.js';
import { promptStorageScope } from '@/cli/commands/shared/prompts/storage-scope.js';
import {
  AGENT_TARGET_OPTION_DESCRIPTION,
  resolveAgentSetupTargets,
  type AgentSetupTarget,
  type TargetAgent,
} from '@/cli/commands/shared/agent-targets.js';
import { RegistrationItemNotFoundError, ConfigurationError } from '@/utils/errors.js';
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
import { RegistrationList } from '@/cli/commands/shared/registration-targets.js';
import { registeredFor, sharedTargets } from '@/utils/skill-registrations.js';

export interface SetupCommandOptions {
  profile?: string;
  project?: string;
  allProjects?: boolean;
  agent?: string;
  verbose?: boolean;
  assistant?: string;
  scope?: string;
  mode?: string;
  yes?: boolean;
}

interface ApplyChangesResult {
  registered: Assistant[];
  unregistered: CodemieAssistant[];
}

export function createAssistantsSetupCommand(hostAgent?: TargetAgent): Command {
  const command = new Command('setup');

  command
    .description(MESSAGES.SETUP.COMMAND_DESCRIPTION)
    .option('--profile <name>', MESSAGES.SETUP.OPTION_PROFILE)
    .option('--project <project>', MESSAGES.SETUP.OPTION_PROJECT)
    .option('--all-projects', MESSAGES.SETUP.OPTION_ALL_PROJECTS)
    .option('--agent <agents>', AGENT_TARGET_OPTION_DESCRIPTION)
    .option('--assistant <ids>', MESSAGES.SETUP.OPTION_ASSISTANT)
    .option('--scope <scope>', MESSAGES.SETUP.OPTION_SCOPE)
    .option('--mode <mode>', MESSAGES.SETUP.OPTION_MODE)
    .option('-y, --yes', MESSAGES.SETUP.OPTION_YES)
    .option('-v, --verbose', MESSAGES.SHARED.OPTION_VERBOSE)
    .action(async (options: SetupCommandOptions) => {
      if (options.verbose) {
        enableVerboseLogging();
      }

      try {
        await setupAssistants(options, hostAgent);
      } catch (error: unknown) {
        handleSetupError(error, 'setup assistants');
      }
    });

  return command;
}

async function setupAssistants(options: SetupCommandOptions, hostAgent?: TargetAgent): Promise<void> {
  if (isHeadlessMode(options, process.stdin.isTTY === true)) {
    return setupAssistantsHeadless(options, hostAgent);
  }

  const profileName = options.profile || await ConfigLoader.getActiveProfileName() || 'default';
  const workingDir = process.cwd();
  logger.debug('Setting up assistants', { profileName, options });

  const config = await ConfigLoader.load(workingDir, { name: profileName });
  const client = await getAuthenticatedClient(config);
  const target = await resolveAgentSetupTargets(options.agent, hostAgent);
  // Only the agents being set up decide what counts as registered: an assistant another agent has
  // is offered again, and deselecting it here leaves that agent's copy alone.
  const registeredAssistants = await loadRegisteredAssistants(target);
  config.codemieAssistants = registeredAssistants;

  const { selectedIds, action } = await promptAssistantSelection(config, options, client);
  if (action === ACTIONS.CANCEL) {
    console.log(chalk.dim(MESSAGES.SETUP.NO_CHANGES_MADE));
    return;
  }

  const fetcher = createDataFetcher({ config, client, options });
  const { found: selectedAssistants, missing } = await fetcher.fetchAssistantsByIds(selectedIds, []);
  const staleAssistants = resolveMissingAssistants(missing, registeredAssistants);
  const staleWarnings = staleAssistants.map(entry => SHARED_MESSAGES.WARNING_STALE_REGISTRATION('assistant', entry.name, entry.id));
  // The prompts below clear the screen on every render, so the warnings are
  // drawn inside the next prompt and repeated once the wizard has finished.
  const printStaleWarnings = (): void => {
    for (const warning of staleWarnings) {
      console.log(chalk.yellow(warning));
    }
  };
  const staleIds = new Set(staleAssistants.map(a => a.id));
  const activeIds = selectedIds.filter(id => !staleIds.has(id));

  let registrationModes = new Map<string, RegistrationMode>();

  if (selectedAssistants.length > 0) {
    let configurationComplete = false;

    while (!configurationComplete) {
      const { choice, cancelled, back } = await promptModeSelection(staleWarnings);

      if (cancelled) {
        console.log(chalk.dim(MESSAGES.SETUP.NO_CHANGES_MADE));
        printStaleWarnings();
        return;
      }

      if (back) {
        return setupAssistants(options);
      }

      if (choice === CONFIGURATION_CHOICE.SUBAGENTS) {
        for (const assistant of selectedAssistants) {
          registrationModes.set(assistant.id, REGISTRATION_MODE.AGENT);
        }
        configurationComplete = true;
      } else if (choice === CONFIGURATION_CHOICE.SKILLS) {
        for (const assistant of selectedAssistants) {
          registrationModes.set(assistant.id, REGISTRATION_MODE.SKILL);
        }
        configurationComplete = true;
      } else {
        const registeredIds = new Set(registeredAssistants.map(a => a.id));
        // The saved mode is Claude Code's: seed it from Claude Code's registrations, never from
        // another agent's registration of the same assistant.
        const claudeRegistrations = await loadRegisteredAssistants(['claude']);

        const { registrationModes: modes, action: configAction } = await promptManualConfiguration(
          selectedAssistants as Assistant[],
          registeredIds,
          claudeRegistrations,
          staleWarnings
        );

        if (configAction === ACTION_TYPE.CANCEL) {
          console.log(chalk.dim(MESSAGES.SETUP.NO_CHANGES_MADE));
          printStaleWarnings();
          return;
        }

        if (configAction === ACTION_TYPE.BACK) {
          continue;
        }

        registrationModes = modes;
        configurationComplete = true;
      }
    }
  }

  const storageScope = await promptStorageScope({
    title: MESSAGES.SETUP.PROMPT_STORAGE_SCOPE,
    localNote: MESSAGES.SETUP.STORAGE_LOCAL_NOTE,
    notices: selectedAssistants.length > 0 ? [] : staleWarnings,
    localAvailable: await ConfigLoader.hasLocalScope(workingDir),
  });

  // The selection above spans both scopes, where a project registration hides the global one.
  // What is removed, rewritten and saved comes from the scope being written only.
  const scopeAssistants = await ConfigLoader.loadAssistantsByScope(storageScope, workingDir);
  const registeredInScope = registeredFor(scopeAssistants, target).filter(a => !staleIds.has(a.id));

  const { registered, unregistered, saved } = await applyChangesAndSave({
    selectedIds: activeIds,
    allAssistants: selectedAssistants,
    registeredInScope,
    list: new RegistrationList(scopeAssistants, ASSISTANT_REGISTRATION_MERGE),
    registrationModes,
    scope: storageScope,
    workingDir,
    target,
  });

  if (saved === null) {
    displaySummary(registered, unregistered, profileName, registeredAssistants);
    printStaleWarnings();
    return;
  }

  displaySummary(registered, unregistered, profileName, saved, ConfigLoader.getConfigLocationLabel(storageScope, workingDir));
  printStaleWarnings();
}

interface HeadlessAssistantFlags {
  identifiers: string[];
  storageScope: StorageScope;
  registrationMode: RegistrationMode;
  target: AgentSetupTarget;
}

/**
 * Validates and parses every headless input before any network call or write, so a
 * missing or invalid flag aborts with an error naming it. `--agent` may come from
 * the hosting agent (`codemie-<agent> setup assistants`); nothing else is inferred.
 */
function parseHeadlessAssistantFlags(
  options: SetupCommandOptions,
  hostAgent?: TargetAgent
): HeadlessAssistantFlags {
  if (options.project || options.allProjects) {
    throw new ConfigurationError(
      'Non-interactive registration does not support --project/--all-projects. '
      + 'Name the assistants explicitly with --assistant (id, slug, or exact name).'
    );
  }

  return {
    identifiers: parseListFlag(requireFlag(options.assistant, '--assistant')),
    storageScope: parseScopeFlag(requireFlag(options.scope, '--scope')),
    registrationMode: parseRegistrationModeFlag(requireFlag(options.mode, '--mode')),
    target: resolveHeadlessAgentTarget(options.agent, hostAgent),
  };
}

/**
 * Non-interactive branch of `codemie setup assistants`. Every prompt
 * (assistant selection, mode selection, manual configuration, storage scope,
 * agent target detection/selection) is skipped in favour of flags, validated
 * up front so an invalid or missing flag, or an unresolvable identifier,
 * aborts before any network call or write happens.
 */
export async function setupAssistantsHeadless(options: SetupCommandOptions, hostAgent?: TargetAgent): Promise<void> {
  const profileName = options.profile || await ConfigLoader.getActiveProfileName() || 'default';
  const workingDir = process.cwd();
  logger.debug('Setting up assistants (headless)', { profileName, options, hostAgent });

  const { identifiers, storageScope, registrationMode, target } = parseHeadlessAssistantFlags(options, hostAgent);
  await assertLocalScopeAvailable(storageScope, workingDir);

  const config = await ConfigLoader.load(workingDir, { name: profileName });
  const client = await getAuthenticatedClient(config, { nonInteractive: true });
  // Only the scope being written may be read here: the cross-scope merged view
  // would copy the other scope's registrations into this one on save.
  const registeredAssistants = await ConfigLoader.loadAssistantsByScope(storageScope, workingDir);
  config.codemieAssistants = registeredAssistants;

  const fetcher = createDataFetcher({ config, client, options });
  const catalog = await fetcher.fetchAllVisibleAssistants();

  const resolvedAssistants = resolveIdentifiers('assistant', identifiers, catalog);
  const selectedIds = Array.from(new Set(resolvedAssistants.map(assistant => assistant.id)));
  const { inScope } = partitionRegisteredByRequest(registeredAssistants, selectedIds);

  const registrationModes = new Map<string, RegistrationMode>(
    selectedIds.map(id => [id, registrationMode])
  );

  const { registered, unregistered, saved } = await applyChangesAndSave({
    selectedIds,
    allAssistants: catalog,
    registeredInScope: inScope,
    // Headless registration is purely additive: every already-registered assistant the
    // request does not name, and every agent it does not name, keeps its registration.
    list: new RegistrationList(registeredAssistants, ASSISTANT_REGISTRATION_MERGE),
    registrationModes,
    scope: storageScope,
    workingDir,
    target,
  });

  if (saved === null) {
    displaySummary(registered, unregistered, profileName, registeredAssistants);
    return;
  }

  displaySummary(registered, unregistered, profileName, saved, ConfigLoader.getConfigLocationLabel(storageScope, workingDir));
}

interface ApplyAndSaveParams {
  selectedIds: string[];
  allAssistants: (Assistant | AssistantBase)[];
  registeredInScope: CodemieAssistant[];
  /** The saved registrations of the scope being written, kept in step with the batch. */
  list: RegistrationList<CodemieAssistant>;
  registrationModes: Map<string, RegistrationMode>;
  scope: StorageScope;
  workingDir: string;
  target: AgentSetupTarget;
}

interface ApplyAndSaveResult extends ApplyChangesResult {
  /** The saved list, or null when there was nothing to apply and nothing was saved. */
  saved: CodemieAssistant[] | null;
}

/**
 * Applies the registration batch and saves the config, including when the batch
 * aborts partway: whatever reached disk is recorded before the error propagates,
 * so the config never claims less than what exists.
 */
async function applyChangesAndSave(params: ApplyAndSaveParams): Promise<ApplyAndSaveResult> {
  const { scope, workingDir, list } = params;
  const save = (items: CodemieAssistant[]): Promise<void> =>
    ConfigLoader.saveAssistantsToProjectConfig(workingDir, scope, items);

  try {
    const result = await applyChanges(
      params.selectedIds,
      params.allAssistants,
      params.registeredInScope,
      params.registrationModes,
      scope,
      workingDir,
      params.target,
      list
    );

    if (result.registered.length === 0 && result.unregistered.length === 0) {
      return { ...result, saved: null };
    }

    const saved = list.items;
    await save(saved);

    return { ...result, saved };
  } catch (error) {
    await persistPartialWrites(list, save);
    throw error;
  }
}

function parseRegistrationModeFlag(value: string): RegistrationMode {
  const normalized = value.trim().toLowerCase();

  if (normalized === REGISTRATION_MODE.AGENT || normalized === REGISTRATION_MODE.SKILL) {
    return normalized;
  }

  throw new ConfigurationError(`Invalid --mode: "${value}". Expected "agent" or "skill".`);
}

async function applyChanges(
  selectedIds: string[],
  allAssistants: (Assistant | AssistantBase)[],
  registeredAssistants: CodemieAssistant[],
  registrationModes: Map<string, RegistrationMode>,
  scope: StorageScope,
  workingDir: string | undefined,
  target: AgentSetupTarget,
  /** Records each write and removal as it reaches disk, so a caller can record a partial batch. */
  list: RegistrationList<CodemieAssistant>
): Promise<ApplyChangesResult> {
  const { toRegister, toUnregister } = determineChanges(selectedIds, allAssistants, registeredAssistants);
  const selectedSet = new Set(selectedIds);
  const toReregister = registeredAssistants.filter(a => selectedSet.has(a.id));

  if (toRegister.length === 0 && toUnregister.length === 0 && toReregister.length === 0) {
    console.log(chalk.yellow(MESSAGES.SETUP.NO_CHANGES_TO_APPLY));
    return { registered: [], unregistered: [] };
  }

  for (const assistant of toUnregister) {
    const agents = sharedTargets(assistant, target);
    await unregisterAssistant(assistant, scope, workingDir, agents);
    list.removed(assistant, agents);
  }

  const allToRegister = [...toRegister, ...toReregister];

  await registerAllOrAbort(
    allToRegister,
    (assistant) => assistant.name,
    (assistant) => writeOneAssistant(assistant, {
      allAssistants,
      registrationModes,
      scope,
      workingDir,
      target,
      list,
    })
  );

  return {
    registered: [...toRegister, ...getFullAssistants(toReregister, allAssistants)],
    unregistered: toUnregister,
  };
}

interface WriteAssistantContext {
  allAssistants: (Assistant | AssistantBase)[];
  registrationModes: Map<string, RegistrationMode>;
  scope: StorageScope;
  workingDir?: string;
  target: AgentSetupTarget;
  list: RegistrationList<CodemieAssistant>;
}

async function writeOneAssistant(
  assistant: Assistant | CodemieAssistant,
  context: WriteAssistantContext
): Promise<CodemieAssistant> {
  const { allAssistants, registrationModes, scope, workingDir, target, list } = context;
  const fullAssistant = getFullAssistant(assistant, allAssistants);

  if (!fullAssistant) {
    throw new RegistrationItemNotFoundError('assistant', assistant.id);
  }

  // A re-registration removes its previous artifacts immediately before the
  // replacement is written, never up front for the whole batch: an earlier
  // failure would otherwise leave working registrations deleted and unwritten.
  const previousAgents = 'registeredAt' in assistant ? sharedTargets(assistant, target) : [];
  if (previousAgents.length > 0) {
    await unregisterAssistant(assistant as CodemieAssistant, scope, workingDir, previousAgents);
    list.removed(assistant as CodemieAssistant, previousAgents);
  }

  const mode = registrationModes.get(fullAssistant.id) || REGISTRATION_MODE.AGENT;
  const registration = await registerAssistant(fullAssistant, mode, scope, workingDir, target);
  list.added(registration);

  return registration;
}

function getFullAssistant(
  assistant: Assistant | CodemieAssistant,
  allAssistants: (Assistant | AssistantBase)[]
): Assistant | null {
  if ('registeredAt' in assistant) {
    return allAssistants.find(a => a.id === assistant.id) as Assistant || null;
  }
  return assistant as Assistant;
}

function getFullAssistants(
  assistants: CodemieAssistant[],
  allAssistants: (Assistant | AssistantBase)[]
): Assistant[] {
  return assistants
    .map(a => getFullAssistant(a, allAssistants))
    .filter((a): a is Assistant => a !== null);
}
