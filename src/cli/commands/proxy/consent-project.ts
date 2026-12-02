/**
 * The CodeMie project a work-consent folder is granted for: an explicit override, else the analytics project
 * (the proxy profile's, else the one the profile or workspace resolves for the folder). Shared by `consent grant` and `proxy connect`.
 */

import { ConfigurationError } from '@/utils/errors.js';
import { rawProjectHeader } from '@/utils/header-value.js';
import { homedir } from 'node:os';
import { dirname } from 'node:path';
import { canonicalizePath, isPathInside } from '@/agents/core/project-allowlist.js';
import { resolveAnalyticsProject, resolveProfileAnalyticsProject } from '@/agents/core/event-fields/identity-fields.js';

/** Roots, the home directory and any ancestor of it are too broad to connect. */
async function assertConnectableFolder(canonical: string): Promise<void> {
  const home = await canonicalizePath(homedir());
  if (dirname(canonical) === canonical || isPathInside(home, canonical)) {
    throw new ConfigurationError(
      'Refusing to connect a filesystem root, your home directory or one of its parents. Choose a specific project folder.'
    );
  }
}

/**
 * Resolves and validates the project for a consent folder, refusing a folder that cannot be connected (a filesystem
 * root, the home directory or a parent of it) before the caller changes anything. The project may come from the proxy profile, or the profile or workspace
 * configuration; that only proposes it, never grants consent. Throws `ConfigurationError` when none resolves or its
 * name cannot be sent (the analytics protocol carries Latin-1 text only). `profile` names the proxy profile to resolve
 * for (`proxy connect --profile`, before the daemon moves to it) instead of the one the proxy runs on now.
 */
export async function resolveConsentProject(folder: string, override?: string, profile?: string): Promise<string> {
  const canonical = await canonicalizePath(folder);
  await assertConnectableFolder(canonical);
  const project = (override ?? (await defaultProject(canonical, profile))).trim();
  if (!project) {
    throw new ConfigurationError('No CodeMie project resolved for this folder. Pass --project <name>.');
  }
  if (rawProjectHeader(project) === undefined) {
    throw new ConfigurationError(`Project "${project}" cannot be used for a connected work folder: its name has characters the analytics protocol cannot send (only Latin-1 text is supported). Use a project with a supported name.`);
  }
  return project;
}

async function defaultProject(folder: string, profile: string | undefined): Promise<string> {
  return (profile ? await resolveProfileAnalyticsProject(folder, profile) : await resolveAnalyticsProject(folder, undefined)).project;
}
