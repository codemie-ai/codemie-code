/**
 * Antigravity CLI (`agy`) storage locations.
 *
 * agy keeps its data under `~/.gemini`, the folder it shares with Gemini CLI: its own
 * files in `antigravity-cli/`, and the configuration it shares with the Antigravity app
 * (hooks, MCP servers, plugins) in `config/`.
 */

import { join } from 'path';
import { resolveHomeDir } from '../../../utils/paths.js';

/** `~/.gemini/antigravity-cli`: settings, conversations and per-conversation `brain/` folders. */
export function getAgyDataDir(): string {
  return resolveHomeDir(join('.gemini', 'antigravity-cli'));
}

/** `~/.gemini/antigravity-cli/brain`: one folder per conversation, named by its conversation id. */
export function getAgyBrainDir(): string {
  return join(getAgyDataDir(), 'brain');
}

/** The JSONL transcript agy writes for one conversation (the path its hooks report as `transcriptPath`). */
export function getAgyTranscriptPath(conversationId: string): string {
  return join(getAgyBrainDir(), conversationId, '.system_generated', 'logs', 'transcript_full.jsonl');
}

/** `~/.gemini/config/plugins/codemie`: agy loads every plugin folder under `plugins/` at startup. */
export function getAgyCodemiePluginDir(): string {
  return resolveHomeDir(join('.gemini', 'config', 'plugins', 'codemie'));
}
