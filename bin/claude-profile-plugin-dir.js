// The terminal switch plugin lives in write-once, hash-named folders, so a running session is never rewritten.
import { createHash, randomBytes } from 'node:crypto';
import { lstat, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { TERMINAL_PLUGIN_NAME, TERMINAL_SKILL_NAME } from './claude-profile-commands.js';
import { codemieHome } from './claude-profile-codemie-home.js';
import { command } from './claude-profile-process.js';
import { ensureStateDir } from './claude-profile-state-dir.js';

const PLUGIN_ROOT_NAME = 'claude-switch-plugin';
const HOOK_PATH = fileURLToPath(new URL('./claude-profile-hook.js', import.meta.url));

/**
 * @param {string} execPath node binary that runs the hook
 * @param {string} hookPath absolute path of the hook script
 * @returns {Record<string, string>} plugin file contents by path relative to the plugin folder
 */
export function renderPlugin(execPath, hookPath) {
  const invoke = [execPath, hookPath].map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(' ');
  return {
    '.claude-plugin/plugin.json': JSON.stringify({
      name: TERMINAL_PLUGIN_NAME, description: 'CodeMie CLI session commands.', version: '1.0.0',
    }),
    ['skills/' + TERMINAL_SKILL_NAME + '/SKILL.md']: [
      '---', 'description: ' + command.description, 'argument-hint: "' + command.argumentHint + '"',
      'disable-model-invocation: true', '---',
      'If the local switch hook is disabled, report that profile switching is unavailable.',
    ].join('\n'),
    'hooks/hooks.json': JSON.stringify({
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: invoke, timeout: 10 }] }] },
    }),
  };
}

function refuse(dir, why) {
  return new Error('Cannot use the profile switch plugin ' + dir + ': ' + why + '.');
}

// Reuses an existing content dir without reading it: it must be a private real dir with all three files.
// Returns false when it does not exist.
async function checkContentDir(dir, files) {
  const info = await lstat(dir).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw refuse(dir, error.message);
  });
  if (!info) return false;
  if (!info.isDirectory()) throw refuse(dir, 'it is not a real directory');
  if (info.uid !== process.getuid()) throw refuse(dir, 'another user owns it');
  if (info.mode & 0o022) throw refuse(dir, 'group or others can write to it');
  for (const file of files) {
    const present = (await stat(join(dir, file)).catch(() => null))?.isFile();
    if (!present) throw refuse(dir, 'it is incomplete (' + file + ' is missing)');
  }
  return true;
}

async function writeContents(dir, contents) {
  for (const [file, text] of Object.entries(contents)) {
    await mkdir(dirname(join(dir, file)), { recursive: true, mode: 0o700 });
    await writeFile(join(dir, file), text);
  }
}

/**
 * Publishes the plugin folder `<CODEMIE_HOME or ~/.codemie>/claude-switch-plugin/<hash>` unless it already exists.
 * An existing folder is never rewritten or repaired; old hash folders are never pruned.
 *
 * @param {{execPath?: string, hookPath?: string, beforeRename?: () => Promise<void>}} [options] `beforeRename`
 * is a test-only callback run just before the folder is published
 * @returns {Promise<string>} the absolute plugin folder
 * @throws {Error} with a short reason when the folder cannot be created, trusted or is incomplete
 */
export async function ensurePluginDir({ execPath = process.execPath, hookPath = HOOK_PATH, beforeRename } = {}) {
  const contents = renderPlugin(execPath, hookPath);
  const files = Object.keys(contents);
  const hash = createHash('sha256').update(files.map(file => file + '\0' + contents[file]).join('\0'))
    .digest('hex').slice(0, 16);
  const root = join(codemieHome(), PLUGIN_ROOT_NAME);
  const target = join(root, hash);
  await ensureStateDir(root);
  if (await checkContentDir(target, files)) return target;
  const temp = join(root, '.tmp-' + process.pid + '-' + randomBytes(6).toString('hex'));
  try {
    await mkdir(temp, { mode: 0o700 });
    await writeContents(temp, contents);
    await beforeRename?.();
    await rename(temp, target);
    return target;
  } catch (error) {
    await rm(temp, { recursive: true, force: true });
    // Another launch published the same folder first: trust it only after the same checks.
    if ((error.code === 'EEXIST' || error.code === 'ENOTEMPTY') && await checkContentDir(target, files)) return target;
    throw error.message?.startsWith('Cannot use') ? error : refuse(target, error.message);
  }
}
