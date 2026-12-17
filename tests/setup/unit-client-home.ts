/**
 * The temporary home of the unit project: every home-family variable of a unit worker points into it, so a test that
 * runs a real client writer (Copilot CLI hooks, VS Code, Claude Code or Codex settings) never reaches the developer's
 * real home. Shared by vitest.config.ts (the worker env) and real-home-guard.ts (removes the folder after the run).
 *
 * The folder is made fresh with `mkdtempSync` (a new private directory, never one that already exists), so a run never
 * reuses or deletes a folder it did not create. The config and the guard run in the same main Vitest process but may
 * load this module apart: the first to load it creates the folder and keeps its path in a variable named with this
 * process's id, the second reads it from there. A child process has another id, so it never takes the parent's folder.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const HOME_VARIABLE = `CODEMIE_UNIT_CLIENT_HOME_${process.pid}`;

export const UNIT_CLIENT_HOME: string = (process.env[HOME_VARIABLE] ??= mkdtempSync(join(tmpdir(), 'codemie-test-client-home-')));

/** The worker env of the unit project: the OS homes and each client's own home override, all inside the folder. */
export const unitClientHomeEnv: Record<string, string> = {
  HOME: UNIT_CLIENT_HOME,
  USERPROFILE: UNIT_CLIENT_HOME,
  APPDATA: join(UNIT_CLIENT_HOME, 'AppData', 'Roaming'),
  LOCALAPPDATA: join(UNIT_CLIENT_HOME, 'AppData', 'Local'),
  XDG_CONFIG_HOME: join(UNIT_CLIENT_HOME, '.config'),
  COPILOT_HOME: join(UNIT_CLIENT_HOME, '.copilot'),
  CLAUDE_CONFIG_DIR: join(UNIT_CLIENT_HOME, '.claude'),
  CODEX_HOME: join(UNIT_CLIENT_HOME, '.codex'),
};
