/**
 * OpenCode 2.x config layering, pinned in one place.
 * Verified against a real OpenCode 2.2.5 build (Gate 0); findings and probe scripts:
 * docs/superpowers/tasks/2026-12-02-epmcdme-16949-opencode-subagent-depth/gate0-findings.md
 * OPENCODE_CONFIG_DIR replaces the global dir ('configDir' is then the only global-tier layer).
 * Out of scope: system dir and macOS MDM plist outrank the inline layer.
 */

export type ExperimentalMode = 'replace' | 'merge';

export type LayerId = 'global' | 'configDir' | 'envFile' | 'project' | 'dotOpencode' | 'inline';

/** How the `experimental` block combines across layers. */
export const EXPERIMENTAL_MODE: ExperimentalMode = 'replace';

/** Config layers, lowest to highest rank. */
export const LAYER_ORDER: readonly LayerId[] = [
  'global',
  'configDir',
  'envFile',
  'project',
  'dotOpencode',
  'inline'
];
