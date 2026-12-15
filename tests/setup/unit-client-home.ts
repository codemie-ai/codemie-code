/**
 * The temporary home of the unit project: every home-family variable of a unit worker points into it, so a test that
 * runs a real client writer (Copilot CLI hooks, VS Code, Claude Code or Codex settings) never reaches the developer's
 * real home. Shared by vitest.config.ts (the worker env) and real-home-guard.ts (creates and removes the folder).
 *
 * The config and the guard are evaluated in the same main Vitest process, so `process.pid` names one folder per run
 * and concurrent runs never share it.
 */
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const UNIT_CLIENT_HOME = join(tmpdir(), `codemie-test-client-home-${process.pid}`);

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
