/**
 * The ids of every migration, in the order index.ts imports them. A hook (which runs on every agent tool call) asks
 * whether anything is pending before it loads the migrations themselves, and they pull in the configuration and
 * provider modules, so it checks the history against this list instead. Keep it in step with index.ts: a test compares
 * it with what the migrations register.
 */
export const MIGRATION_IDS: readonly string[] = [
  '001-config-rename',
  '002-consolidate-sessions',
  '003-remove-hooks-node',
  '004-skills-assistants-top-level',
  '005-skill-slug-format',
  '006-resolve-hook-command-paths',
  '007-decouple-provider-workspace-config',
  '008-repair-hook-shell-and-stale-paths',
  '009-raise-otlp-prompt-hook-timeout',
  '010-clear-cloned-profile-identity',
  '011-localize-otlp-hook-commands',
  '012-heal-gemini-hook-cmd-shim',
];
