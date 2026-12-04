/**
 * Antigravity CLI (`agy`) storage locations.
 *
 * agy keeps its data under `~/.gemini`, the folder it shares with Gemini CLI: its own
 * files in `antigravity-cli/`, and the configuration it shares with the Antigravity app
 * (hooks, MCP servers, plugins) in `config/`.
 */

import { basename, dirname, join } from 'path';
import { isSamePath, resolveHomeDir } from '../../../utils/paths.js';

/** One folder name, never a path: agy names conversations with UUIDs. */
const CONVERSATION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

/** Whether a value can name an agy conversation, and so a `brain/` folder. */
export function isAgyConversationId(value: string): boolean {
  return CONVERSATION_ID.test(value);
}

/** The conversation a transcript path names: its `brain/` folder, three levels up (see getAgyTranscriptPath). */
export function agyConversationIdOf(transcriptPath: string): string {
  return basename(dirname(dirname(dirname(transcriptPath))));
}

/** Whether a path is the transcript of the conversation it names, inside agy's `brain/` folder. */
export function isAgyTranscriptPath(filePath: string): boolean {
  const conversationId = agyConversationIdOf(filePath);
  return isAgyConversationId(conversationId) && isSamePath(filePath, getAgyTranscriptPath(conversationId));
}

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
