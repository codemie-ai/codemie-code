/**
 * Tells a real Claude Code slash command from a path that starts with `/` (`/tmp is full`).
 *
 * `UserPromptSubmit` has to decide on its own: depending on the Claude Code version it fires before or
 * after `UserPromptExpansion`, and Claude Code does not run the expansion hook until the submit hook has
 * returned, so nothing the expansion hook leaves for this prompt can be waited for.
 *
 * A first word counts as a command when any of these holds, and as plain chat otherwise (a miss costs only
 * the command name, never a folder name):
 *  - it is an MCP prompt (`mcp__server__prompt`);
 *  - it is namespaced (`plugin:command`, every part letter-led with no `.`) and the plugin is installed for the
 *    user (`plugins/installed_plugins.json`) or has already been seen in an expansion. A `:` alone proves nothing:
 *    `/acme-bank.internal:8443 is down` and `/10.0.0.1:8080 hangs` are a host and an address, not commands;
 *  - it is one of the bundled commands below;
 *  - a command or skill file of that name exists in the project (the hook's `cwd` or a parent) or in the user's
 *    Claude Code folder (`CLAUDE_CONFIG_DIR`, else `~/.claude`);
 *  - `UserPromptExpansion` has already expanded a command of that name on this machine (`recordKnownCommand`).
 *    A plugin command typed without its prefix expands as `plugin:command`, so the part after the last `:` is
 *    learned: plugin folders are not scanned.
 */

import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { COMMAND_TOKEN_RE } from '@/agents/core/prompt-grammar.js';
import { getCodemiePath } from '@/utils/paths.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

/**
 * Only a seed: Claude Code adds bundled commands over time. The maintenance-free source is the set of names
 * `UserPromptExpansion` has seen expand on this machine, so a command missing here loses its name at most once.
 * A path whose first part is one of these words (`/run is full`) is counted as that command: only the generic
 * word is sent, never a client or project name, which is why the list holds only Claude Code's own commands.
 */
const BUNDLED_COMMANDS: ReadonlySet<string> = new Set([
  'simplify', 'review', 'security-review', 'init', 'code-review', 'loop', 'batch', 'verify', 'debug',
  'claude-api', 'run', 'update-config', 'fewer-permission-prompts', 'doctor',
]);

const MAX_PARENT_LEVELS = 12;
const MAX_NAME_LENGTH = 100;
const NAME_PART_RE = /^[A-Za-z][A-Za-z0-9_-]*$/;
const MCP_PROMPT_RE = /^mcp__[A-Za-z0-9_-]+$/i;

function learnedPath(name: string): string {
  return getCodemiePath('analytics', 'state', 'known-commands', name);
}

function learnedPluginPath(plugin: string): string {
  return getCodemiePath('analytics', 'state', 'known-plugins', plugin);
}

/** The lower-cased plugin of a namespaced name whose every part is letter-led, or undefined. */
function pluginOf(lower: string): string | undefined {
  const parts = lower.split(':');
  return parts.length > 1 && parts.every((part) => NAME_PART_RE.test(part)) ? parts[0] : undefined;
}

async function installedPlugins(): Promise<Set<string>> {
  const raw = JSON.parse(await readFile(join(userClaudeDir(), 'plugins', 'installed_plugins.json'), 'utf-8')) as unknown;
  const plugins = typeof raw === 'object' && raw !== null ? (raw as { plugins?: unknown }).plugins : undefined;
  const keys = typeof plugins === 'object' && plugins !== null ? Object.keys(plugins) : [];
  return new Set(keys.map((key) => key.slice(0, key.includes('@') ? key.indexOf('@') : key.length).toLowerCase()));
}

async function isKnownPlugin(plugin: string): Promise<boolean> {
  if (await isFile(learnedPluginPath(plugin))) {
    return true;
  }
  try {
    return (await installedPlugins()).has(plugin);
  } catch {
    return false;
  }
}

/**
 * The lower-cased name a learned file may carry: the name itself, or the part after the last `:` of a
 * namespaced one; undefined for an MCP prompt or anything that is not a command name.
 */
function learnableName(name: unknown): string | undefined {
  if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH || !COMMAND_TOKEN_RE.test(name)) {
    return undefined;
  }
  const lower = name.toLowerCase();
  if (lower.startsWith('mcp__')) {
    return undefined;
  }
  const short = lower.slice(lower.lastIndexOf(':') + 1);
  return COMMAND_TOKEN_RE.test(short) && !short.startsWith('mcp__') ? short : undefined;
}

async function isFile(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

function userClaudeDir(): string {
  const configured = process.env.CLAUDE_CONFIG_DIR;
  return typeof configured === 'string' && configured !== '' ? resolve(configured) : join(homedir(), '.claude');
}

async function hasCommandOrSkillFile(claudeDir: string, name: string): Promise<boolean> {
  return (await isFile(join(claudeDir, 'commands', `${name}.md`))) || (await isFile(join(claudeDir, 'skills', name, 'SKILL.md')));
}

async function foundOnDisk(name: string, cwd: string | undefined): Promise<boolean> {
  let dir = typeof cwd === 'string' && cwd !== '' ? resolve(cwd) : undefined;
  for (let level = 0; dir !== undefined && level < MAX_PARENT_LEVELS; level++) {
    if (await hasCommandOrSkillFile(join(dir, '.claude'), name)) {
      return true;
    }
    const parent = dirname(dir);
    dir = parent === dir ? undefined : parent;
  }
  return hasCommandOrSkillFile(userClaudeDir(), name);
}

/**
 * Remembers that Claude Code expanded a command of this name (its short form when namespaced), and the plugin
 * of a namespaced one. Never throws.
 */
export async function recordKnownCommand(name: unknown): Promise<void> {
  const learnable = learnableName(name);
  if (learnable === undefined) {
    return;
  }
  const plugin = pluginOf((name as string).toLowerCase());
  try {
    await mkdir(getCodemiePath('analytics', 'state', 'known-commands'), { recursive: true });
    await writeFile(learnedPath(learnable), '');
    if (plugin !== undefined) {
      await mkdir(getCodemiePath('analytics', 'state', 'known-plugins'), { recursive: true });
      await writeFile(learnedPluginPath(plugin), '');
    }
  } catch (error) {
    logger.debug('[claude-code-otlp] could not record a known command', ...sanitizeLogArgs({ error: String(error) }));
  }
}

/** True when the typed first word (without the slash) is a real command. Never throws; false when unsure. */
export async function isKnownCommand(name: string, cwd: string | undefined): Promise<boolean> {
  if (typeof name !== 'string' || name.length > MAX_NAME_LENGTH || !COMMAND_TOKEN_RE.test(name)) {
    return false;
  }
  const lower = name.toLowerCase();
  if (MCP_PROMPT_RE.test(lower) || BUNDLED_COMMANDS.has(lower)) {
    return true;
  }
  try {
    if (lower.includes(':')) {
      const plugin = pluginOf(lower);
      return plugin !== undefined && (await isKnownPlugin(plugin));
    }
    return (await isFile(learnedPath(lower))) || (await foundOnDisk(name, cwd));
  } catch (error) {
    logger.debug('[claude-code-otlp] could not look up a command', ...sanitizeLogArgs({ error: String(error) }));
    return false;
  }
}
