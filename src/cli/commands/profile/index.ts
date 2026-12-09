import { Command } from 'commander';
import chalk from 'chalk';
import inquirer from 'inquirer';
import { ConfigLoader, type CodeMieConfigOptions } from '../../../utils/config.js';
import { describeModel, resolveModelEnvOrigin } from '@/utils/model-origin.js';
import { logger } from '../../../utils/logger.js';
import { ProfileDisplay } from './display.js';
import { ProviderRegistry } from '../../../providers/core/registry.js';
import { handleAuthValidationFailure } from '../../../providers/core/auth-validation.js';
import { createLoginCommand, createLogoutCommand, createRefreshCommand } from './auth.js';
import { buildSingleChoiceRow } from '../shared/selection/ui.js';
import { promptProfileSelectionCustom } from './selection.js';
import type { ProfileIdentityDisplay } from './display.js';
import { describeProjectBinding } from '../../../utils/project-binding.js';

/** Resolved URL and project text of one profile, as the launcher would use it. */
async function resolveIdentityDisplay(workingDir: string, profileName?: string): Promise<ProfileIdentityDisplay> {
  const resolution = await ConfigLoader.resolveProfileIdentity(workingDir, profileName);
  return {
    codeMieUrl: resolution.identity.codeMieUrl,
    project: describeProjectBinding(resolution.state, resolution.identity.codeMieProject)
  };
}

/**
 * The config `codemie profile status` reports, loaded as the launcher loads it: from the
 * nearest `.codemie` up from `cwd`, with `.env` from `cwd`. `modelText` is the banner's model text.
 */
export async function loadStatusConfig(
  cwd: string
): Promise<{ configDir: string; config: CodeMieConfigOptions; modelText: string }> {
  const { findNearestConfigDir } = await import('@/agents/core/event-fields/identity-fields.js');
  const configDir = await findNearestConfigDir(cwd);
  const config = await ConfigLoader.load(configDir, undefined, cwd);
  const resolution = ConfigLoader.modelResolutionOf(config);
  const modelText = describeModel(
    config.model || 'N/A',
    resolution?.envModelUsed ? resolveModelEnvOrigin() : undefined,
    resolution?.profileModel
  );
  return { configDir, config, modelText };
}

export interface ProfileSelectionChoiceNameOptions {
  name: string;
  provider?: string;
  source?: 'local' | 'global';
  isActive: boolean;
}

export { renderProfileSelectionUI, type ProfileSelectionUIOptions } from './selection.js';

export function createProfileCommand(): Command {
  const command = new Command('profile');

  command
    .description('Manage provider profiles (lists profiles by default)')
    .action(async () => {
      // Default action: list profiles
      await listProfiles();
    })
    .addCommand(createStatusCommand())
    .addCommand(createLoginCommand())
    .addCommand(createLogoutCommand())
    .addCommand(createRefreshCommand())
    .addCommand(createSwitchCommand())
    .addCommand(createDeleteCommand())
    .addCommand(createRenameCommand());

  return command;
}

/**
 * List all profiles with details
 * Uses ProfileDisplay utility for consistent formatting
 */
async function listProfiles(): Promise<void> {
  try {
    const { findNearestConfigDir } = await import('@/agents/core/event-fields/identity-fields.js');
    const workingDir = await findNearestConfigDir(process.cwd());
    const profiles = await ConfigLoader.listProfiles(workingDir);
    const hasLocal = await ConfigLoader.hasLocalConfig(workingDir);
    // Each profile resolves its own identity by name: two global profiles can use
    // different CodeMie URLs and projects (EPMCDME-15411).
    const identities = new Map<string, ProfileIdentityDisplay>();
    for (const p of profiles) {
      identities.set(p.name, await resolveIdentityDisplay(workingDir, p.name));
    }

    // Show context indicator
    if (hasLocal) {
      console.log(chalk.dim('\n  📁 Showing profiles from both local (.codemie/) and global (~/.codemie/) configs\n'));
    }

    ProfileDisplay.formatList(profiles, identities);
  } catch (error: unknown) {
    logger.error('Failed to list profiles:', error);
    process.exit(1);
  }
}

/**
 * Create status command
 * Shows active profile + auth status, prompts for re-auth if invalid
 */
function createStatusCommand(): Command {
  const command = new Command('status');

  command
    .description('Show active profile and authentication status')
    .option('--show-sources', 'Show configuration with source attribution')
    .action(async (options: { showSources?: boolean }) => {
      try {
        if (options.showSources) {
          await handleStatusWithSources();
        } else {
          await handleStatus();
        }
      } catch (error: unknown) {
        logger.error('Failed to get profile status:', error);
        process.exit(1);
      }
    });

  return command;
}

/**
 * Handle status command
 * Display profile info + auth status, prompt for re-auth if invalid
 */
async function handleStatus(): Promise<void> {
  const { configDir, config, modelText } = await loadStatusConfig(process.cwd());
  const profiles = await ConfigLoader.listProfiles(configDir);
  const activeProfileName = await ConfigLoader.getActiveProfileName(configDir);
  const hasLocalConfig = await ConfigLoader.hasLocalConfig(configDir);

  // Find active profile
  const activeProfileInfo = profiles.find(p => p.name === activeProfileName);
  if (!activeProfileInfo) {
    console.log(chalk.yellow('\nNo active profile found. Run "codemie setup" to create one.\n'));
    return;
  }

  // Check if provider supports auth validation
  const provider = ProviderRegistry.getProvider(config.provider || '');
  const setupSteps = provider ? ProviderRegistry.getSetupSteps(config.provider || '') : null;

  // Get auth status if provider implements validation
  let authStatus;
  if (setupSteps?.validateAuth) {
    try {
      const validationResult = await setupSteps.validateAuth(config);

      if (validationResult.valid) {
        authStatus = setupSteps.getAuthStatus
          ? await setupSteps.getAuthStatus(config)
          : undefined;
      } else {
        const reauthed = await handleAuthValidationFailure(validationResult, setupSteps, config);

        if (reauthed) {
          // Re-fetch auth status after successful re-authentication
          authStatus = setupSteps.getAuthStatus
            ? await setupSteps.getAuthStatus(config)
            : undefined;
          console.log(chalk.green('\n✓ Authentication refreshed successfully\n'));
        } else {
          console.log(chalk.yellow('\n⚠️  Authentication required to use this profile\n'));
          return;
        }
      }
    } catch (error) {
      logger.error('Auth status check error:', error);
    }
  }

  // Show source indicator
  const sourceIndicator = hasLocalConfig
    ? chalk.yellow('(source: local .codemie/)')
    : chalk.cyan('(source: global ~/.codemie/)');

  // Display profile + auth status
  ProfileDisplay.formatStatus(activeProfileInfo, authStatus, {
    ...(await resolveIdentityDisplay(configDir)),
    model: modelText
  });
  console.log(chalk.dim(`\n  Configuration ${sourceIndicator}`));
  console.log(chalk.dim(`  Use --show-sources to see detailed source attribution\n`));
}

/**
 * Handle status command with source attribution
 * Shows where each configuration value comes from
 */
async function handleStatusWithSources(): Promise<void> {
  const { findNearestConfigDir } = await import('@/agents/core/event-fields/identity-fields.js');
  const cwd = process.cwd();
  await ConfigLoader.showWithSources(await findNearestConfigDir(cwd), cwd);
}

export function buildProfileSelectionChoiceName({
  name,
  provider,
  source,
  isActive,
}: ProfileSelectionChoiceNameOptions): string {
  const providerInfo = chalk.dim(`(${provider || 'N/A'})`);
  const sourceIndicator = source === 'local'
    ? chalk.yellow(' [Local]')
    : chalk.cyan(' [Global]');
  const displayName = isActive
    ? chalk.green.bold(name)
    : chalk.white(name);

  return buildSingleChoiceRow({
    label: `${displayName} ${providerInfo}${sourceIndicator}`,
    isCursor: false,
    isSelected: isActive,
    formatLabel: value => value,
    formatSelectedMarker: marker => chalk.green(marker),
    formatUnselectedMarker: marker => chalk.white(marker),
  });
}

/**
 * Prompt user to select a profile interactively
 * Reusable method for switch, delete, and other commands
 */
async function promptProfileSelection(message: string, workingDir: string = process.cwd()): Promise<string> {
  const profiles = await ConfigLoader.listProfiles(workingDir);

  if (profiles.length === 0) {
    throw new Error('No profiles found. Run "codemie setup" to create one.');
  }

  const currentActive = await ConfigLoader.getActiveProfileName(workingDir);
  return promptProfileSelectionCustom(
    message,
    profiles.map(profile => ({
      ...profile,
      active: profile.name === currentActive,
    }))
  );
}

function createSwitchCommand(): Command {
  const command = new Command('switch');

  command
    .description('Switch active profile')
    .argument('[profile]', 'Profile name to switch to (optional - will prompt if not provided)')
    .action(async (profileName?: string) => {
      try {
        const workingDir = process.cwd();
        const hasLocal = await ConfigLoader.hasLocalConfig(workingDir);

        // If no profile name provided, prompt interactively
        if (!profileName) {
          const profiles = await ConfigLoader.listProfiles(workingDir);

          if (profiles.length === 0) {
            console.log(chalk.yellow('\nNo profiles found. Run "codemie setup" to create one.\n'));
            return;
          }

          const currentActive = await ConfigLoader.getActiveProfileName(workingDir);
          profileName = await promptProfileSelection('Select profile to switch to:', workingDir);

          // If already active, no need to switch
          if (profileName === currentActive) {
            console.log(chalk.yellow(`\nProfile "${profileName}" is already active.\n`));
            return;
          }
        }

        // TypeScript guard - profileName is guaranteed to be defined here
        if (!profileName) {
          throw new Error('Profile name is required');
        }

        await ConfigLoader.switchProfile(profileName, workingDir);

        const location = hasLocal ? 'local config' : 'global config';
        console.log(chalk.green(`\n✓ Switched to profile "${profileName}" in ${location}\n`));
      } catch (error: unknown) {
        logger.error('Failed to switch profile:', error);
        process.exit(1);
      }
    });

  return command;
}

function createDeleteCommand(): Command {
  const command = new Command('delete');

  command
    .description('Delete a profile')
    .argument('[profile]', 'Profile name to delete (optional - will prompt if not provided)')
    .option('-y, --yes', 'Skip confirmation')
    .action(async (profileName?: string, options: { yes?: boolean } = {}) => {
      try {
        const workingDir = process.cwd();
        const hasLocal = await ConfigLoader.hasLocalConfig(workingDir);

        // If no profile name provided, prompt interactively
        if (!profileName) {
          const profiles = await ConfigLoader.listProfiles(workingDir);

          if (profiles.length === 0) {
            console.log(chalk.yellow('\nNo profiles found. Run "codemie setup" to create one.\n'));
            return;
          }

          profileName = await promptProfileSelection('Select profile to delete:', workingDir);
        }

        // TypeScript guard
        if (!profileName) {
          throw new Error('Profile name is required');
        }

        // Confirmation
        if (!options.yes) {
          const location = hasLocal ? 'local config' : 'global config';
          const { confirm } = await inquirer.prompt([
            {
              type: 'confirm',
              name: 'confirm',
              message: `Are you sure you want to delete profile "${profileName}" from ${location}?`,
              default: false
            }
          ]);

          if (!confirm) {
            console.log(chalk.yellow('\nDeletion cancelled.\n'));
            return;
          }
        }

        await ConfigLoader.deleteProfile(profileName, workingDir);
        console.log(chalk.green(`\n✓ Profile "${profileName}" deleted\n`));

        // Check if any profiles remain
        const remainingProfiles = await ConfigLoader.listProfiles(workingDir);

        if (remainingProfiles.length === 0) {
          // No profiles left - show setup message
          console.log(chalk.yellow('No profiles remaining.'));
          console.log(chalk.white('Run ') + chalk.cyan('codemie setup') + chalk.white(' to create a new profile.\n'));
        } else {
          // Show new active profile if switched
          const activeProfile = await ConfigLoader.getActiveProfileName(workingDir);
          if (activeProfile) {
            console.log(chalk.white(`Active profile is now: ${activeProfile}\n`));
          }
        }
      } catch (error: unknown) {
        logger.error('Failed to delete profile:', error);
        process.exit(1);
      }
    });

  return command;
}

function createRenameCommand(): Command {
  const command = new Command('rename');

  command
    .description('Rename a profile')
    .argument('<old-name>', 'Current profile name')
    .argument('<new-name>', 'New profile name')
    .action(async (oldName: string, newName: string) => {
      try {
        await ConfigLoader.renameProfile(oldName, newName);
        console.log(chalk.green(`\n✓ Profile renamed from "${oldName}" to "${newName}"\n`));
      } catch (error: unknown) {
        logger.error('Failed to rename profile:', error);
        process.exit(1);
      }
    });

  return command;
}
