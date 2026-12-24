import { Command } from 'commander';
import inquirer from 'inquirer';
import chalk from 'chalk';
import ora from 'ora';
import { ConfigLoader } from '../../utils/config.js';
import type { CodeMieConfigOptions, ProviderProfile } from '../../env/types.js';
import { logger } from '../../utils/logger.js';
import { ProviderRegistry } from '../../providers/index.js';
import {
  getAllProviderChoices,
  displaySetupSuccess,
  displaySetupError,
  getAllModelChoices
} from '../../providers/integration/setup-ui.js';
import { FirstTimeExperience } from '../first-time.js';
import { AgentRegistry } from '../../agents/registry.js';
import type { VersionCompatibilityResult } from '../../agents/core/types.js';
import { createAssistantsSetupCommand } from './assistants/setup/index.js';
import { createSkillsSetupCommand } from './skills/setup/index.js';
import { basename, join, resolve as resolvePath } from 'path';
import { ConfigurationError } from '../../utils/errors.js';
import { getCodemiePath } from '../../utils/paths.js';
import { resolveProjectRoot } from '../../utils/project-root.js';
import { resolveMainCheckout } from '../../utils/git-main-checkout.js';
import { findMainCheckoutConfigDirs } from '../../utils/main-checkout-config.js';
import {
  addOptedInProject,
  addProjectConfigVersion,
  readOptedInProjects,
  readReductionFlag,
  removeOptedInProject,
  removeProjectReductionFlag,
  writeGlobalReductionFlag,
  writeProjectReductionFlag,
} from '../../utils/analytics-reduction-setting.js';
import { isClaudeCodeOtlpOnProtobuf } from './proxy/connectors/claude-code-otlp.js';

/**
 * Global profile record for a setup result. A subscription profile whose owner
 * declined CodeMie analytics in this run (no CodeMie URL or project) is stored off
 * CodeMie (`codeMieProject: null`), so it never falls back to the shared project.
 */
export function globalProfileFromSetup(providerName: string, config: Partial<CodeMieConfigOptions>): ProviderProfile {
  const declinedCodeMie = ProviderRegistry.getProvider(providerName)?.customProperties?.canStayOffCodeMie === true
    && !config.codeMieUrl && !config.codeMieProject;
  return declinedCodeMie ? { ...(config as ProviderProfile), codeMieProject: null } : (config as ProviderProfile);
}

export function createSetupCommand(): Command {
  const command = new Command('setup');

  command
    .description('Interactive setup wizard for CodeMie Code')
    .option('--force', 'Force re-setup even if config exists')
    .option('-v, --verbose', 'Enable verbose debug output with detailed API logs')
    .addCommand(createAssistantsSetupCommand().name('assistants'))
    .addCommand(createSkillsSetupCommand().name('skills'))
    .action(async (options: { force?: boolean; verbose?: boolean }) => {
      // Enable debug mode if verbose flag is set
      if (options.verbose) {
        process.env.CODEMIE_DEBUG = 'true';

        // Show log file location
        const logFilePath = logger.getLogFilePath();
        if (logFilePath) {
          console.log(chalk.dim(`Debug logs: ${logFilePath}\n`));
        }
      }

      try {
        await runSetupWizard(options.force);
      } catch (error: unknown) {
        logger.error('Setup failed:', error);
        process.exit(1);
      }
    });

  return command;
}

async function runSetupWizard(force?: boolean): Promise<void> {
  // Show ecosystem introduction
  FirstTimeExperience.showEcosystemIntro();

  // Check if config already exists (both global and local)
  const hasGlobalConfig = await ConfigLoader.hasGlobalConfig();
  // A project file that holds only the analytics setting is not a profile store (EPMCDME-17748).
  const hasLocalConfig = await ConfigLoader.hasLocalProfileStore();
  let profileName: string | null = null;
  let isUpdate = false;
  let storageLocation: 'global' | 'local' = 'global';

  // Determine setup mode
  if (!force && (hasGlobalConfig || hasLocalConfig)) {
    const profiles = await ConfigLoader.listProfiles();

    if (profiles.length > 0) {
      console.log(chalk.cyan('\n📋 Existing Profiles:\n'));
      profiles.forEach(({ name, active, profile }) => {
        const activeMarker = active ? chalk.green('● ') : chalk.white('○ ');
        console.log(`${activeMarker}${chalk.white(name)} (${profile.provider})`);
      });
      console.log('');

      // If local config exists in current directory, show indicator
      if (hasLocalConfig) {
        console.log(chalk.yellow(`Local configuration detected in current directory\n`));
      }

      const { action } = await inquirer.prompt([
        {
          type: 'list',
          name: 'action',
          message: 'What would you like to do?',
          choices: [
            { name: 'Add a new profile', value: 'add' },
            { name: 'Update an existing profile', value: 'update' },
            { name: 'Cancel', value: 'cancel' }
          ]
        }
      ]);

      if (action === 'cancel') {
        console.log(chalk.yellow('\nSetup cancelled.\n'));
        return;
      }

      if (action === 'update') {
        const { selectedProfile } = await inquirer.prompt([
          {
            type: 'list',
            name: 'selectedProfile',
            message: 'Select profile to update:',
            choices: profiles.map(p => ({ name: p.name, value: p.name }))
          }
        ]);
        profileName = selectedProfile;
        isUpdate = true;
        console.log(chalk.white(`\nUpdating profile: ${chalk.cyan(profileName)}\n`));

        storageLocation = await updateStorageLocation(process.cwd(), selectedProfile);
      } else {
        // Adding new profile - ask where to store it
        console.log(chalk.white('\nConfiguring new profile...\n'));

        const { storage } = await inquirer.prompt([
          {
            type: 'list',
            name: 'storage',
            message: 'Where would you like to store this configuration?',
            choices: [
              {
                name: `${chalk.cyan('Global')} ${chalk.dim('(~/.codemie/) - Available across all repositories')}`,
                value: 'global'
              },
              {
                name: `${chalk.yellow('Local')} ${chalk.dim('(.codemie/) - Only for this repository')}`,
                value: 'local'
              }
            ],
            default: 'global'
          }
        ]);
        storageLocation = storage;

        if (storageLocation === 'local') {
          console.log(chalk.dim('\nNote: This will create a project-specific configuration.'));
          console.log(chalk.dim('Missing fields will fallback to your global config.\n'));
        }
      }
    } else {
      // Config file exists but no profiles - treat as fresh setup
      console.log(chalk.white("Let's configure your AI assistant.\n"));

      // Ask for storage location for fresh setup too
      const { storage } = await inquirer.prompt([
        {
          type: 'list',
          name: 'storage',
          message: 'Where would you like to store this configuration?',
          choices: [
            {
              name: `${chalk.cyan('Global')} ${chalk.dim('(~/.codemie/) - Available across all repositories')}`,
              value: 'global'
            },
            {
              name: `${chalk.yellow('Local')} ${chalk.dim('(.codemie/) - Only for this repository')}`,
              value: 'local'
            }
          ],
          default: 'global'
        }
      ]);
      storageLocation = storage;
    }
  } else {
    // First time setup - ask for storage location
    console.log(chalk.white("Let's configure your AI assistant.\n"));

    const { storage } = await inquirer.prompt([
      {
        type: 'list',
        name: 'storage',
        message: 'Where would you like to store this configuration?',
        choices: [
          {
            name: `${chalk.cyan('Global')} ${chalk.dim('(~/.codemie/) - Available across all repositories')}`,
            value: 'global'
          },
          {
            name: `${chalk.yellow('Local')} ${chalk.dim('(.codemie/) - Only for this repository')}`,
            value: 'local'
          }
        ],
        default: 'global'
      }
    ]);
    storageLocation = storage;

    if (storageLocation === 'local') {
      console.log(chalk.dim('\nNote: This will create a project-specific configuration.'));
      console.log(chalk.dim('Missing fields will fallback to your global config.\n'));
    }
  }

  // Step 1: Get all registered providers from ProviderRegistry
  const registeredProviders = ProviderRegistry.getAllProviders();
  const allProviderChoices = getAllProviderChoices(registeredProviders);

  const { provider } = await inquirer.prompt([
    {
      type: 'list',
      name: 'provider',
      message: 'Choose your LLM provider:\n',
      choices: allProviderChoices,
      pageSize: 15,
      // Default to highest priority provider (SSO has priority 0)
      default: allProviderChoices[0]?.value
    }
  ]);

  // Get setup steps from provider registry
  const setupSteps = ProviderRegistry.getSetupSteps(provider);

  if (!setupSteps) {
    throw new Error(`Provider "${provider}" does not have setup steps configured`);
  }

  // Use plugin-based setup flow
  await handlePluginSetup(provider, setupSteps, profileName, isUpdate, storageLocation);
}

/**
 * Handle plugin-based setup flow
 *
 * Uses ProviderSetupSteps from ProviderRegistry for clean, extensible setup
 */
export async function handlePluginSetup(
  providerName: string,
  setupSteps: any,
  profileName: string | null,
  isUpdate: boolean,
  storageLocation: 'global' | 'local' = 'global'
): Promise<void> {
  try {
    const providerTemplate = ProviderRegistry.getProvider(providerName);

    // Step 1: Get credentials
    const credentials = await setupSteps.getCredentials(isUpdate);

    // Step 2: Fetch models
    const modelsSpinner = ora('Fetching available models...').start();
    let models: string[] = [];

    try {
      models = await setupSteps.fetchModels(credentials);
      modelsSpinner.succeed(chalk.green(`Found ${models.length} available models`));
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      modelsSpinner.warn(chalk.yellow(`Could not fetch models: ${message} - will use manual entry`));
      models = [];
    }

    // Step 3: Model selection
    let selectedModel: string;
    const preselectedModel = setupSteps.selectModel
      ? await setupSteps.selectModel(credentials, models, providerTemplate)
      : undefined;

    if (preselectedModel) {
      selectedModel = preselectedModel;
      logger.success(`Model selected automatically: ${selectedModel}`);
    } else {
      selectedModel = await promptForModelSelection(models, providerTemplate, setupSteps, credentials);
    }

    // Step 3.5: Install model if provider supports it (e.g., Ollama)
    if (providerTemplate?.supportsModelInstallation && setupSteps.installModel) {
      await setupSteps.installModel(credentials, selectedModel, models);
    }

    // Step 3.6: Auto-configure model tiers for Claude
    let modelTiers: { haikuModel?: string; sonnetModel?: string; opusModel?: string } = {};
    const claudeAgent = AgentRegistry.getAgent('claude');
    if (claudeAgent) {
      const claudeMetadata = (claudeAgent as any).metadata;
      const supportsClaude = claudeMetadata?.supportedProviders?.includes(providerName);
      if (supportsClaude) {
        modelTiers = await autoSelectModelTiers(models, selectedModel);
      }
    }

    // Step 4: Build configuration
    const config = setupSteps.buildConfig(credentials, selectedModel);

    const userEmail = credentials.additionalConfig?.userEmail as string | undefined;
    if (userEmail) {
      await ConfigLoader.saveUserEmail(userEmail);
    }

    // Merge model tiers into config
    config.haikuModel = modelTiers.haikuModel;
    config.sonnetModel = modelTiers.sonnetModel;
    config.opusModel = modelTiers.opusModel;

    // Step 5: Ask for profile name (if creating new)
    let finalProfileName = profileName;
    if (!isUpdate && profileName === null) {
      finalProfileName = await promptForProfileName(providerName);
    }

    // Step 6: Save profile
    const saveSpinner = ora('Saving profile...').start();

    try {
      config.name = finalProfileName!;
      const workingDir = process.cwd();

      if (storageLocation === 'local') {
        // Save to local .codemie/ directory
        await ConfigLoader.initProjectConfig(workingDir, {
          profileName: finalProfileName!,
          ...config
        });

        const configPath = `${workingDir}/.codemie/codemie-cli.config.json`;
        saveSpinner.succeed(chalk.green(`Profile "${finalProfileName}" saved to local config`));
        console.log(chalk.dim(`  Location: ${configPath}`));

        // For local configs, the profile is automatically active if it's the only one or if it's being created
        // Check if we should prompt to activate it
        if (!isUpdate) {
          const profiles = await ConfigLoader.listProfiles(workingDir);
          const activeProfile = await ConfigLoader.getActiveProfileName(workingDir);

          if (profiles.length > 1 && activeProfile !== finalProfileName) {
            const { switchToNew } = await inquirer.prompt([
              {
                type: 'confirm',
                name: 'switchToNew',
                message: `Switch to profile "${finalProfileName}" as active in local config?`,
                default: true
              }
            ]);

            if (switchToNew) {
              await ConfigLoader.switchProfile(finalProfileName!, workingDir);
              console.log(chalk.green(`✓ Switched to profile "${finalProfileName}" in local config`));
            }
          }
        }
      } else {
        // Save to global ~/.codemie/ directory. A subscription profile whose owner
        // declined CodeMie analytics in this run is stored off CodeMie (`null`), so it
        // never falls back to the shared project of another profile (EPMCDME-15411).
        await ConfigLoader.saveProfile(finalProfileName!, globalProfileFromSetup(providerName, config));
        saveSpinner.succeed(chalk.green(`Profile "${finalProfileName}" saved to global config`));

        // Switch to new profile if needed (for global configs)
        if (!isUpdate) {
          const activeProfile = await ConfigLoader.getActiveProfileName(workingDir);
          if (activeProfile !== finalProfileName) {
            const { switchToNew } = await inquirer.prompt([
              {
                type: 'confirm',
                name: 'switchToNew',
                message: `Switch to profile "${finalProfileName}" as active?`,
                default: true
              }
            ]);

            if (switchToNew) {
              await ConfigLoader.switchProfile(finalProfileName!, workingDir);
              console.log(chalk.green(`✓ Switched to profile "${finalProfileName}"`));
            }
          }
        }
      }

      // Display success
      displaySetupSuccess(finalProfileName!, providerName, selectedModel);

      // Show next steps based on storage location
      if (storageLocation === 'local') {
        console.log(chalk.cyan('\n💡 Next steps:'));
        console.log(chalk.white('   This repository will now use project-specific settings'));
        console.log(chalk.white('   View config: '), chalk.blueBright('codemie profile status --show-sources'));
        console.log(chalk.white('   Edit config: '), chalk.blueBright('cat .codemie/codemie-cli.config.json'));
        console.log();
      }

      // Analytics prompt reduction step (all providers)
      await runAnalyticsReductionStep();

      // Check and install Claude if needed (only during first-time setup, not updates)
      if (!isUpdate && storageLocation === 'global') {
        await checkAndInstallClaude();
      }

    } catch (error) {
      saveSpinner.fail(chalk.red('Failed to save profile'));
      throw error;
    }

  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : String(error);
    const providerTemplate = ProviderRegistry.getProvider(providerName);
    displaySetupError(new Error(errorMessage), providerTemplate?.setupInstructions);
    throw error;
  }
}

type ReductionChoice = 'off' | 'keep' | 'global' | 'project' | 'projectOnly';

/** After turning global off: name the projects that keep their own setting, so nothing stays on unnoticed. */
async function printProjectsStillOn(): Promise<void> {
  const projects = await readOptedInProjects();
  if (projects === 'unreadable') {
    console.log(chalk.dim('  Projects turned on separately keep it on (the project list could not be read).'));
    return;
  }
  const stillOn: string[] = [];
  for (const dir of projects) {
    if ((await readReductionFlag(join(dir, '.codemie', 'codemie-cli.config.json'))) !== 'off') {
      stillOn.push(basename(dir));
    }
  }
  if (stillOn.length > 0) {
    console.log(chalk.dim(`  Still on for: ${stillOn.join(', ')}`));
  }
}

/** Re-run `codemie proxy connect --claude-otlp` (same code path, JSON protocol) after reduction was turned on. */
async function reconnectClaudeOtlp(): Promise<void> {
  const { connectTargets } = await import('./proxy/connect-orchestrator.js');
  const { ANALYTICS_AGGREGATES } = await import('./proxy/analytics-clients.js');
  const aggregate = ANALYTICS_AGGREGATES.find((a) => a.id === 'claude-otlp');
  const targets = Object.fromEntries((aggregate?.members ?? []).map((member) => [member, true]));
  // A privacy step never asks which profile connect uses: the recorded profile is kept.
  await connectTargets({ targets, aggregates: ['claude-otlp'], keepRecordedProfile: true });
}

/**
 * Setup step: "Analytics prompt reduction". Writes only the flag (and, for a project, the home list entry);
 * "off" with nothing on leaves every file untouched. Write failures are shown and setup continues.
 */
export async function runAnalyticsReductionStep(): Promise<void> {
  printAnalyticsPrivacyIntro();
  const ctx = await readReductionContext();
  printCurrentReduction(ctx);

  const reduction = await promptReductionChoice(ctx);
  if (!reduction) {
    return;
  }

  const progress: ReductionProgress = { flagWritten: false, flagTurnedOff: false, globalOffPending: false };
  try {
    if (!(await applyReductionChoice(reduction, ctx, progress))) {
      return; // turned off: nothing more to offer
    }
  } catch (error) {
    const message = error instanceof ConfigurationError || error instanceof Error ? error.message : String(error);
    if (progress.globalOffPending) {
      console.log(chalk.yellow(`Prompts are hidden for ${ctx.projectName}, but reduction could not be turned off for all projects, so it stays on for all of them: ${message}`));
    } else if (progress.flagWritten) {
      console.log(chalk.yellow(`Prompts are ${progress.flagTurnedOff ? 'no longer hidden' : 'hidden'} for ${ctx.projectName}, but the list of projects with this setting could not be updated: ${message}`));
    } else {
      console.log(chalk.red(`Could not save the analytics privacy setting: ${message}`));
    }
    return;
  }

  await offerProtobufReconnect();
}

interface ReductionContext {
  projectDir: string;
  projectName: string;
  projectConfig: string;
  globalOn: boolean;
  projectState: Awaited<ReturnType<typeof readReductionFlag>>;
  /** The project root resolves to a directory whose config file is the global one (e.g. running setup from home). */
  projectIsGlobal: boolean;
  /**
   * Set when the project is a linked git worktree: the project setting of its main checkout, or of the folder that
   * holds its bare repository, read in place. `label` names which of the two it is. As in the hook, a nested config
   * counts too: `onDir` is the directory nearest to the current one whose config hides prompts, absent when none does.
   */
  mainCheckout?: { label: 'main checkout' | 'repository folder'; dir: string; onDir?: string };
  /** Set when the project is a linked git worktree whose main checkout could not be found. */
  mainCheckoutUnknown?: {
    /** Hooks reduce here anyway, because some project on this machine opted in (or that list is unreadable). */
    reduced: boolean;
  };
}

/**
 * Where "Update an existing profile" saves: the scope where the selected profile lives (local wins when the name is
 * in both scopes). A project file without profiles (only the analytics setting, or only registered assistants) never
 * receives a global profile (EPMCDME-17748).
 */
export async function updateStorageLocation(workingDir: string, profileName: string): Promise<'local' | 'global'> {
  if (!(await ConfigLoader.hasLocalProfileStore(workingDir))) return 'global';
  const profiles = await ConfigLoader.listProfiles(workingDir);
  return profiles.some((p) => p.name === profileName && p.source === 'local') ? 'local' : 'global';
}

interface ReductionProgress {
  flagWritten: boolean;
  flagTurnedOff: boolean;
  /** The project flag and list entry are saved and only the global switch-off is pending ("On for this project only"). */
  globalOffPending: boolean;
}

function printAnalyticsPrivacyIntro(): void {
  console.log(chalk.cyan('\nAnalytics privacy'));
  console.log(chalk.dim('Hide prompts and project details in the analytics CodeMie collects.'));
  console.log(chalk.dim('  Sent:   commands (/commit), skill and agent names, ticket and MR numbers, metrics'));
  console.log(chalk.dim('  Hidden: prompt text, file paths, tool input/output, branch names (ticket keys kept)'));
  console.log(chalk.dim('  Note:   conversation history in CodeMie chat is not affected.'));
}

async function readReductionContext(): Promise<ReductionContext> {
  const projectDir = resolveProjectRoot(process.cwd());
  const projectConfig = join(projectDir, '.codemie', 'codemie-cli.config.json');
  const globalConfig = getCodemiePath('codemie-cli.config.json');
  const globalOn = (await readReductionFlag(globalConfig)) !== 'off';
  const projectState = await readReductionFlag(projectConfig);
  const main = await resolveMainCheckout(projectDir);
  let mainCheckout: ReductionContext['mainCheckout'];
  if (main.kind === 'checkout' || main.kind === 'bare') {
    mainCheckout = { label: main.kind === 'bare' ? 'repository folder' : 'main checkout', dir: main.dir };
    for (const dir of await findMainCheckoutConfigDirs(main, projectDir, process.cwd())) {
      if ((await readReductionFlag(join(dir, '.codemie', 'codemie-cli.config.json'))) === 'off') continue;
      mainCheckout.onDir = dir;
      break;
    }
  }
  const optedIn = main.kind === 'unknown' ? await readOptedInProjects() : [];
  return {
    projectDir,
    projectName: basename(projectDir),
    projectConfig,
    globalOn,
    projectState,
    projectIsGlobal: resolvePath(projectConfig) === resolvePath(globalConfig),
    ...(mainCheckout ? { mainCheckout } : {}),
    ...(main.kind === 'unknown' ? { mainCheckoutUnknown: { reduced: optedIn === 'unreadable' || optedIn.length > 0 } } : {})
  };
}

function printCurrentReduction(ctx: ReductionContext): void {
  const mainOnDir = ctx.mainCheckout?.onDir;
  const mainPart = ctx.mainCheckout
    ? ` · ${ctx.mainCheckout.label} ${mainOnDir ? 'on' : 'off'}`
    : ctx.mainCheckoutUnknown ? ' · main checkout not found' : '';
  if (ctx.globalOn) {
    // The project's own flag outlives a later global switch-off, so it is still noted when set.
    const ownSetting = ctx.projectState === 'on'
      ? ' · this project also has its own setting'
      : ctx.projectState === 'unreadable' ? " · this project's setting could not be read" : '';
    const projectPart = ctx.projectIsGlobal ? '' : `, including this one (${ctx.projectName})${ownSetting}`;
    console.log(chalk.white(`\nCurrent: on for all projects${projectPart}${mainPart}`));
  } else if (ctx.projectIsGlobal) {
    console.log(chalk.white(`\nCurrent: global off${mainPart}`));
  } else {
    console.log(chalk.white(`\nCurrent: global off · this project (${ctx.projectName}) ${ctx.projectState === 'off' ? 'off' : 'on'}${mainPart}`));
  }
  if (ctx.mainCheckout && mainOnDir && ctx.projectState === 'off') {
    // Setup edits only the config at a repository's root, so a nested one has to be changed by hand.
    const howToTurnOff = mainOnDir === ctx.mainCheckout.dir
      ? 'Run setup there to turn it off.'
      : `To turn it off, remove "promptReduction" from ${join(mainOnDir, '.codemie', 'codemie-cli.config.json')}.`;
    console.log(chalk.dim(`  Prompts are already hidden here through the ${ctx.mainCheckout.label} (${mainOnDir}); choosing Off here does not change that. ${howToTurnOff}`));
  }
  if (ctx.mainCheckoutUnknown && !ctx.globalOn && ctx.projectState === 'off') {
    console.log(chalk.yellow('! This is a git worktree, but its main checkout could not be found, so its setting may not apply here.'));
    console.log(chalk.yellow(ctx.mainCheckoutUnknown.reduced
      ? '  Prompts are hidden here for now, because a project on this machine has them hidden. To be sure, turn it on here too.'
      : '  To hide prompts in this worktree, turn it on here.'));
  }
  if (ctx.projectIsGlobal) {
    console.log(chalk.dim('  This directory has no project setting of its own (its config is the global one).'));
  }
}

function reductionChoices(ctx: ReductionContext): { choices: Array<{ name: string; value: ReductionChoice }>; defaultChoice: ReductionChoice } {
  const projectOnly = { name: `On for this project only (${ctx.projectName})`, value: 'projectOnly' as const };
  if (ctx.globalOn) {
    return {
      choices: [
        { name: 'Keep on for all projects', value: 'keep' },
        { name: 'Off', value: 'off' },
        ...(ctx.projectIsGlobal ? [] : [projectOnly])
      ],
      defaultChoice: 'keep'
    };
  }
  return {
    choices: [
      { name: 'Off', value: 'off' },
      { name: 'On for all projects', value: 'global' },
      ...(ctx.projectIsGlobal ? [] : [{ name: projectOnly.name, value: 'project' as const }])
    ],
    defaultChoice: ctx.projectState === 'off' || ctx.projectIsGlobal ? 'off' : 'project'
  };
}

async function promptReductionChoice(ctx: ReductionContext): Promise<ReductionChoice | undefined> {
  const { choices, defaultChoice } = reductionChoices(ctx);
  try {
    const { reduction } = await inquirer.prompt([
      { type: 'list', name: 'reduction', message: 'Hide prompts in analytics?', choices, default: defaultChoice }
    ]);
    return reduction as ReductionChoice;
  } catch (error) {
    console.log(chalk.yellow(`Analytics privacy step skipped: ${error instanceof Error ? error.message : String(error)}`));
    return undefined;
  }
}

/** Writes the chosen setting. Resolves false for Off (nothing further to offer), true when reduction is on. */
async function applyReductionChoice(reduction: ReductionChoice, ctx: ReductionContext, progress: ReductionProgress): Promise<boolean> {
  if (reduction === 'keep') {
    await versionProjectConfig(ctx);
    return true;
  }
  if (reduction === 'off') {
    await turnOffReduction(ctx, progress);
    return false;
  }
  if (reduction === 'global') {
    await writeGlobalReductionFlag(true);
    console.log(chalk.green('✓ Prompts hidden in analytics for all projects'));
    await versionProjectConfig(ctx);
    return true;
  }
  // The project is written first: if that fails nothing has changed, instead of global being off with no project on.
  await writeProjectReductionFlag(ctx.projectDir);
  progress.flagWritten = true;
  await addOptedInProject(ctx.projectDir);
  if (reduction === 'projectOnly') {
    progress.globalOffPending = true;
    await writeGlobalReductionFlag(false);
    progress.globalOffPending = false;
    console.log(chalk.green('✓ Turned off for all projects'));
  }
  console.log(chalk.green(`✓ Prompts hidden in analytics for ${ctx.projectName}`));
  console.log(chalk.dim('  Saved in .codemie/codemie-cli.config.json (commit it to apply for your team; teammates need CodeMie CLI 0.17.6 or later)'));
  if (reduction === 'projectOnly') {
    await printProjectsStillOn();
  }
  return true;
}

/** A project file that keeps reduction on gets `version: 2` when it lacks one, so released CLI 0.17.6+ can read it. */
async function versionProjectConfig(ctx: ReductionContext): Promise<void> {
  if (ctx.projectState !== 'on' || ctx.projectIsGlobal) return;
  if (await addProjectConfigVersion(ctx.projectDir)) {
    console.log(chalk.dim('  Added "version": 2 to .codemie/codemie-cli.config.json (commit it; teammates need CodeMie CLI 0.17.6 or later)'));
  }
}

/** Why prompts of this worktree stay hidden with its own and the global setting off; `undefined` when they do not. */
async function stillHiddenReason(ctx: ReductionContext): Promise<string | undefined> {
  if (ctx.mainCheckout?.onDir) return `Prompts stay hidden through the ${ctx.mainCheckout.label}.`;
  if (!ctx.mainCheckoutUnknown) return undefined;
  // Read again: turning this project off has just taken it off the list.
  const optedIn = await readOptedInProjects();
  return optedIn === 'unreadable' || optedIn.length > 0
    ? 'Prompts stay hidden while the main checkout cannot be found and another project has them hidden.'
    : undefined;
}

async function turnOffReduction(ctx: ReductionContext, progress: ReductionProgress): Promise<void> {
  if (ctx.globalOn) {
    await writeGlobalReductionFlag(false);
    console.log(chalk.green('✓ Turned off for all projects'));
  }
  if (ctx.projectState === 'on' && !ctx.projectIsGlobal) {
    // The project config is often committed: the setting is removed, never set to false for the whole team.
    const deleted = await removeProjectReductionFlag(ctx.projectDir);
    progress.flagWritten = true;
    progress.flagTurnedOff = true;
    await removeOptedInProject(ctx.projectDir);
    console.log(chalk.green(`✓ Turned off for ${ctx.projectName}`));
    console.log(chalk.dim(deleted
      ? '  Deleted .codemie/codemie-cli.config.json (commit the deletion)'
      : '  Removed the setting from .codemie/codemie-cli.config.json'));
  } else if (ctx.projectState === 'unreadable' && !ctx.projectIsGlobal) {
    // An unreadable file is treated as on by every reader, so it is not "already off".
    console.log(chalk.yellow(`! The project config (${ctx.projectConfig}) is not valid JSON, so prompts stay hidden.`));
    console.log(chalk.yellow('  Fix or move the file, then run this step again to turn reduction off.'));
  }
  const stillHidden = await stillHiddenReason(ctx);
  if (stillHidden) {
    console.log(chalk.dim(stillHidden));
  } else if (!ctx.globalOn && (ctx.projectState === 'off' || ctx.projectIsGlobal)) {
    console.log(chalk.dim('Already off, nothing to change.'));
  }
  if (ctx.globalOn) {
    await printProjectsStillOn();
  }
}

async function offerProtobufReconnect(): Promise<void> {
  if (!(await isClaudeCodeOtlpOnProtobuf())) {
    return;
  }
  console.log(chalk.yellow("! Claude Code sends native analytics in a format CodeMie can't filter (http/protobuf),"));
  console.log(chalk.yellow('  so those records are skipped while prompts are hidden.'));
  let reconnect: boolean;
  try {
    ({ reconnect } = await inquirer.prompt([
      { type: 'confirm', name: 'reconnect', message: 'Switch to http/json?', default: true }
    ]));
  } catch (error) {
    console.log(chalk.yellow(`Reconnect skipped: ${error instanceof Error ? error.message : String(error)}`));
    return;
  }
  if (reconnect) {
    try {
      await reconnectClaudeOtlp();
    } catch (error) {
      console.log(chalk.red(`Reconnect failed: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
}

/**
 * Prompt for profile name
 *
 * Generates unique default name and validates input
 */
async function promptForProfileName(providerName: string): Promise<string> {
  const profiles = await ConfigLoader.listProfiles();
  const existingNames = profiles.map(p => p.name);

  // Suggest a default name based on provider template
  let defaultName = 'default';
  if (existingNames.length > 0) {
    // If profiles exist, use provider's defaultProfileName or provider name
    const providerTemplate = ProviderRegistry.getProvider(providerName);
    defaultName = providerTemplate?.defaultProfileName || providerName;
    // Make it unique if needed
    let counter = 1;
    let suggestedName = defaultName;
    while (existingNames.includes(suggestedName)) {
      suggestedName = `${defaultName}-${counter}`;
      counter++;
    }
    defaultName = suggestedName;
  }

  const { newProfileName } = await inquirer.prompt([
    {
      type: 'input',
      name: 'newProfileName',
      message: 'Enter a name for this profile:',
      default: defaultName,
      validate: (input: string) => {
        if (!input.trim()) return 'Profile name is required';
        if (existingNames.includes(input.trim())) {
          return 'A profile with this name already exists';
        }
        return true;
      }
    }
  ]);

  return newProfileName ? newProfileName.trim() : newProfileName;
}

/**
 * Prompt for model selection with metadata
 *
 * Uses getAllModelChoices for enriched display
 */
async function promptForModelSelection(
  models: string[],
  providerTemplate?: any,
  setupSteps?: any,
  credentials?: any
): Promise<string> {
  const canSearch = typeof setupSteps?.searchModel === 'function';

  if (models.length === 0) {
    if (canSearch) {
      const { entryMethod } = await inquirer.prompt([
        {
          type: 'list',
          name: 'entryMethod',
          message: 'No models found. How would you like to choose a model?',
          choices: [
            { name: chalk.cyan('🔍 Search Ollama library...'), value: 'search' },
            { name: 'Enter model name manually', value: 'manual' }
          ]
        }
      ]);

      if (entryMethod === 'search') {
        const searched = await setupSteps.searchModel(credentials);
        if (searched) {
          return searched;
        }
        // User backed out of search - fall through to manual entry
      }
    }

    const { manualModel } = await inquirer.prompt([
      {
        type: 'input',
        name: 'manualModel',
        message: 'Enter model name manually:',
        default: providerTemplate?.recommendedModels?.[0] || 'gpt-5.5',
        validate: (input: string) => input.trim() !== '' || 'Model name is required'
      }
    ]);
    return manualModel ? manualModel.trim() : manualModel;
  }

  // Live-computed recommendations (fits this machine + agent-ready + most
  // popular) when the provider supports it; falls back to the template's
  // static recommendedModels inside getAllModelChoices otherwise.
  let recommendedOverrideIds: Set<string> | undefined;
  if (typeof setupSteps?.getRecommendedModels === 'function') {
    const recommendSpinner = ora('Finding recommended models...').start();
    try {
      const recommended = await setupSteps.getRecommendedModels(models, credentials);
      recommendedOverrideIds = new Set(recommended);
      recommendSpinner.stop();
    } catch {
      recommendSpinner.stop();
      // Non-fatal - just show the list without recommendations.
    }
  }

  // Loop so backing out of search re-shows this list instead of dead-ending
  for (;;) {
    // Use getAllModelChoices for enriched display with metadata
    const choices = [
      ...getAllModelChoices(models, providerTemplate, recommendedOverrideIds),
      { name: chalk.white('Custom model (manual entry)...'), value: 'custom' },
      ...(canSearch ? [{ name: chalk.cyan('🔍 Search Ollama library...'), value: 'search' }] : [])
    ];

    const { selectedModel } = await inquirer.prompt([
      {
        type: 'list',
        name: 'selectedModel',
        message: `Choose a model (${models.length} available):`,
        choices,
        pageSize: 15
      }
    ]);

    if (selectedModel === 'search') {
      const searched = await setupSteps.searchModel(credentials);
      if (searched) {
        return searched;
      }
      continue;
    }

    if (selectedModel === 'custom') {
      const { customModel } = await inquirer.prompt([
        {
          type: 'input',
          name: 'customModel',
          message: 'Enter model name:',
          validate: (input: string) => input.trim() !== '' || 'Model is required'
        }
      ]);
      return customModel ? customModel.trim() : customModel;
    }

    return selectedModel;
  }
}

/**
 * Helper function to parse model version from model name
 * Handles different naming patterns:
 * - claude-4-opus → [4]
 * - claude-opus-4-5-20251101 → [4, 5, 20251101]
 * - claude-4-5-sonnet → [4, 5]
 * - claude-haiku-4-5-20251001 → [4, 5, 20251001]
 * - claude-haiku-4.5 → [4, 5] (dots converted to dashes)
 * - claude-opus-4.6.20260205 → [4, 6, 20260205]
 *
 * @param modelName - The model name to parse
 * @returns Array of version numbers, or empty array if no numbers found
 */
function parseModelVersion(modelName: string): number[] {
  // Normalize dots to dashes for consistent parsing
  // claude-haiku-4.5 → claude-haiku-4-5
  const normalized = modelName.replace(/\./g, '-');

  // Extract all numeric segments from model name
  const numbers = normalized.match(/\d+/g);
  if (!numbers) return [];
  return numbers.map(n => parseInt(n, 10));
}

/**
 * Helper function to compare two model versions
 * Returns: 1 if a > b, -1 if a < b, 0 if equal
 *
 * If version parsing fails for either model, falls back to string comparison
 * to ensure consistent ordering (better than random selection).
 *
 * @param a - First model name
 * @param b - Second model name
 * @returns Comparison result: 1 (a > b), -1 (a < b), 0 (equal)
 */
function compareModelVersions(a: string, b: string): number {
  const versionA = parseModelVersion(a);
  const versionB = parseModelVersion(b);

  // If either version couldn't be parsed, fall back to string comparison
  if (versionA.length === 0 || versionB.length === 0) {
    logger.debug('Version parsing failed, falling back to string comparison', {
      modelA: a,
      modelB: b,
      parsedA: versionA,
      parsedB: versionB
    });
    return a.localeCompare(b);
  }

  const maxLength = Math.max(versionA.length, versionB.length);

  for (let i = 0; i < maxLength; i++) {
    const numA = versionA[i] || 0;
    const numB = versionB[i] || 0;

    if (numA > numB) return 1;
    if (numA < numB) return -1;
  }

  return 0;
}

/**
 * Automatically select model tiers for Claude (haiku/sonnet/opus)
 *
 * Selection logic:
 * 1. Check if ANTHROPIC_DEFAULT_*_MODEL env vars are already set - use those if present
 * 2. Otherwise, auto-select from available models:
 *    - Haiku: latest haiku model
 *    - Sonnet: use the user-selected model (passed as selectedModel)
 *    - Opus: latest opus model
 *
 * Latest = highest version number parsed from model name
 */
export async function autoSelectModelTiers(
  models: string[],
  selectedModel: string
): Promise<{ haikuModel?: string; sonnetModel?: string; opusModel?: string }> {
  // Check if environment variables are already set
  const envHaiku = process.env.ANTHROPIC_DEFAULT_HAIKU_MODEL;
  const envSonnet = process.env.ANTHROPIC_DEFAULT_SONNET_MODEL;
  const envOpus = process.env.ANTHROPIC_DEFAULT_OPUS_MODEL;

  // Auto-select from available models with validation against env vars
  const result: { haikuModel?: string; sonnetModel?: string; opusModel?: string } = {};

  // Filter models by type
  const haikuModels = models.filter(m => m.toLowerCase().includes('haiku'));
  const sonnetModels = models.filter(m => m.toLowerCase().includes('sonnet'));
  const opusModels = models.filter(m => m.toLowerCase().includes('opus'));

  // Select latest haiku model (or use env var if set and valid)
  if (envHaiku && haikuModels.includes(envHaiku)) {
    result.haikuModel = envHaiku;
    logger.debug('Using haiku model from environment variable', { model: envHaiku });
  } else if (haikuModels.length > 0) {
    // Sort haiku models by version (descending) and pick the latest
    // Even if version parsing fails, sorting will still work (falls back to string comparison)
    const sortedHaiku = [...haikuModels].sort((a, b) => compareModelVersions(b, a));
    const latestHaiku = sortedHaiku[0];
    result.haikuModel = latestHaiku;
    logger.debug('Auto-selected haiku model', {
      selected: latestHaiku,
      candidates: haikuModels,
      sortedOrder: sortedHaiku
    });
  }

  // Select sonnet model: prefer env var (if valid), then selectedModel if it's sonnet-class, then
  // auto-select the latest sonnet model from the available list (same pattern as haiku/opus).
  // This ensures the Custom Sonnet slot in Claude Code's /model picker is always populated
  // with a real sonnet model when one is provisioned, regardless of which tier the user
  // selected as their primary model (EPMCDME-12779).
  if (envSonnet && sonnetModels.includes(envSonnet)) {
    result.sonnetModel = envSonnet;
    logger.debug('Using sonnet model from environment variable', { model: envSonnet });
  } else if (selectedModel.toLowerCase().includes('sonnet')) {
    result.sonnetModel = selectedModel;
    logger.debug('Using selected model as sonnet tier', { model: selectedModel });
  } else if (sonnetModels.length > 0) {
    const sortedSonnet = [...sonnetModels].sort((a, b) => compareModelVersions(b, a));
    const latestSonnet = sortedSonnet[0];
    result.sonnetModel = latestSonnet;
    logger.debug('Auto-selected sonnet model', {
      selected: latestSonnet,
      candidates: sonnetModels,
      sortedOrder: sortedSonnet
    });
  } else {
    logger.debug('No sonnet model available — sonnet tier not assigned', { availableModels: models });
  }

  // Select latest opus model (or use env var if set and valid)
  if (envOpus && opusModels.includes(envOpus)) {
    result.opusModel = envOpus;
    logger.debug('Using opus model from environment variable', { model: envOpus });
  } else if (opusModels.length > 0) {
    // Sort opus models by version (descending) and pick the latest
    // Even if version parsing fails, sorting will still work (falls back to string comparison)
    const sortedOpus = [...opusModels].sort((a, b) => compareModelVersions(b, a));
    const latestOpus = sortedOpus[0];
    result.opusModel = latestOpus;
    logger.debug('Auto-selected opus model', {
      selected: latestOpus,
      candidates: opusModels,
      sortedOrder: sortedOpus
    });
  }

  return result;
}

/**
 * Check and install Claude Code if needed
 * Called during first-time setup to ensure Claude is installed with supported version
 */
async function checkAndInstallClaude(): Promise<void> {
  try {
    const claude = AgentRegistry.getAgent('claude');
    if (!claude) {
      // Claude agent not found in registry, skip installation
      return;
    }

    const isInstalled = await claude.isInstalled();

    if (!isInstalled) {
      // Claude not installed - prompt to install
      console.log();
      console.log(chalk.yellow('○ Claude Code is not installed'));
      console.log();

      const { installClaude } = await inquirer.prompt([
        {
          type: 'confirm',
          name: 'installClaude',
          message: 'Would you like to install Claude Code now?',
          default: true,
        },
      ]);

      if (installClaude) {
        const spinner = ora('Installing Claude Code (supported version)...').start();

        try {
          // Install supported version
          if (claude.installVersion) {
            await claude.installVersion('supported');
          } else {
            await claude.install();
          }

          const installedVersion = await claude.getVersion();
          const versionStr = installedVersion ? ` v${installedVersion}` : '';

          spinner.succeed(chalk.green(`Claude Code${versionStr} installed successfully`));

          // Show next steps
          console.log();
          console.log(chalk.cyan('💡 Next steps:'));
          console.log(chalk.white('   Interactive mode:'), chalk.blueBright('codemie-claude'));
          console.log(chalk.white('   Single task:'), chalk.blueBright('codemie-claude --task "your task"'));
          console.log();
        } catch (error: unknown) {
          spinner.fail(chalk.red('Failed to install Claude Code'));
          logger.error('Claude installation failed during setup', { error });
          console.log();
          console.log(chalk.yellow('You can install it manually later using:'));
          console.log(chalk.blueBright('  codemie install claude --supported'));
          console.log();
        }
      } else {
        console.log();
        console.log(chalk.gray('Skipped Claude Code installation'));
        console.log(chalk.yellow('You can install it later using:'), chalk.blueBright('codemie install claude --supported'));
        console.log();
      }
    } else {
      // Claude installed - check version compatibility with timeout protection
      if (claude.checkVersionCompatibility) {
        try {
          // Add timeout protection to avoid blocking setup if version check hangs
          const compat = await Promise.race([
            claude.checkVersionCompatibility(),
            new Promise<never>((_, reject) =>
              setTimeout(() => reject(new Error('Version check timeout')), 3000)
            )
          ]) as VersionCompatibilityResult;

          if (compat.isNewer) {
            // Installed version is newer than supported
            console.log();
            console.log(chalk.yellow(`⚠️  Claude Code v${compat.installedVersion} is installed`));
            console.log(chalk.yellow(`   CodeMie has only tested and verified v${compat.supportedVersion}`));
            console.log();
            console.log(chalk.white('   To install the supported version:'));
            console.log(chalk.blueBright('   codemie install claude --supported'));
            console.log();
          } else if (compat.compatible) {
            // Version is compatible (same or older than supported)
            console.log();
            console.log(chalk.green(`✓ Claude Code v${compat.installedVersion} is installed`));
            console.log();
          }
        } catch (error) {
          // Silently skip version check if it fails - don't block setup
          logger.debug('Claude version check skipped during setup', { error });
          console.log();
          console.log(chalk.green(`✓ Claude Code is installed`));
          console.log();
        }
      } else {
        // No version check available, just show installed message
        console.log();
        console.log(chalk.green(`✓ Claude Code is installed`));
        console.log();
      }
    }
  } catch (error) {
    // Don't fail setup if Claude check/install fails
    logger.error('Error checking/installing Claude:', error);
  }
}

/*
 * Note: Old SSO setup function (handleAiRunSSOSetup) has been removed.
 * It has been replaced by the plugin-based SSOSetupSteps in src/providers/plugins/sso/
 * All SSO setup logic is now handled through the ProviderRegistry plugin system.
 */
