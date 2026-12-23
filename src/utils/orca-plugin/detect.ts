/**
 * Orca CLI detection. Candidates are data keyed by platform; lookups are injectable so tests never reach a real Orca.
 */
import { existsSync } from 'fs';
import { getCommandPath } from '@/utils/processes.js';

export const ORCA_CLI_ENV = 'ORCA_CLI_COMMAND';
export const MACOS_ORCA_PATH = '/Applications/Orca.app/Contents/Resources/bin/orca';

/** Upper bound for the PATH lookup (`which` / `where.exe`). */
const PATH_LOOKUP_TIMEOUT_MS = 2000;

export interface OrcaDetectDeps {
  fileExists: (path: string) => boolean;
  /** Resolve a command on PATH to its full path, or null. */
  getCommandPath: (command: string) => Promise<string | null>;
}

export const defaultDetectDeps: OrcaDetectDeps = {
  fileExists: existsSync,
  getCommandPath: (command) => getCommandPath(command, PATH_LOOKUP_TIMEOUT_MS),
};

type Candidate =
  | { kind: 'env'; name: string }
  | { kind: 'file'; path: string }
  | { kind: 'path'; command: string };

const PATH_ONLY: Candidate[] = [
  { kind: 'env', name: ORCA_CLI_ENV },
  { kind: 'path', command: 'orca' },
];

const CANDIDATES: Partial<Record<NodeJS.Platform, Candidate[]>> = {
  darwin: [
    { kind: 'env', name: ORCA_CLI_ENV },
    { kind: 'file', path: MACOS_ORCA_PATH },
    { kind: 'path', command: 'orca' },
  ],
};

/**
 * Find the Orca CLI, in order: the `ORCA_CLI_COMMAND` override, the macOS app bundle, `orca` on PATH.
 * Linux and Windows use the override and PATH only.
 * @returns the command to run, or null when Orca is not found
 */
export async function detectOrca(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  deps: OrcaDetectDeps = defaultDetectDeps,
): Promise<string | null> {
  for (const candidate of CANDIDATES[platform] ?? PATH_ONLY) {
    if (candidate.kind === 'env') {
      const value = env[candidate.name]?.trim();
      if (value) return value;
    } else if (candidate.kind === 'file') {
      if (deps.fileExists(candidate.path)) return candidate.path;
    } else {
      const found = await deps.getCommandPath(candidate.command);
      if (found) return found;
    }
  }
  return null;
}
