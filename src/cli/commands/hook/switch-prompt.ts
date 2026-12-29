import { createConnection } from 'node:net';
import type { BaseHookEvent } from '@/agents/core/types.js';

/**
 * Matches only the plugin's registered /codemie:switch-profile command; group 1 is the optional profile argument.
 * Stream-JSON sessions get no launcher socket, so the check stays a no-op there and the stream launcher handles
 * the same message itself.
 */
export const SWITCH_PATTERN = /^\/codemie:switch-profile(?:\s+([\s\S]*))?$/;

const DEFAULT_REASON = 'Profile switching is unavailable in this session.';
const SOCKET_TIMEOUT_MS = 8000;

async function askLauncher(socketPath: string, request: Record<string, unknown>): Promise<string> {
  const socket = createConnection(socketPath);
  socket.setTimeout(SOCKET_TIMEOUT_MS, () => socket.destroy());
  try {
    socket.write(JSON.stringify(request) + '\n');
    let reply = '';
    for await (const chunk of socket) reply += chunk;
    if (reply) return (JSON.parse(reply) as { reason: string }).reason;
  } catch {
    // Always consume the local command, even when the launcher has exited.
  } finally {
    socket.destroy();
  }
  return DEFAULT_REASON;
}

/**
 * Answers a UserPromptSubmit event that is a profile switch request: forwards `{profile, id, transcript}` to the
 * launcher's socket and prints the block decision so Claude drops the prompt. Does nothing, and returns false, when
 * the launcher set no socket (the plugin outlives the launcher), on win32 (no profile switching there), or when the
 * prompt is any other text.
 *
 * @param event the UserPromptSubmit payload
 * @param socketPath the launcher's switch socket, usually CODEMIE_CLAUDE_SWITCH_SOCKET
 * @returns whether the prompt was consumed as a switch request
 */
export async function forwardSwitchRequest(
  event: BaseHookEvent & { prompt?: unknown },
  socketPath: string | undefined
): Promise<boolean> {
  if (!socketPath || process.platform === 'win32' || typeof event.prompt !== 'string') return false;
  const match = SWITCH_PATTERN.exec(event.prompt);
  if (!match) return false;
  const reason = await askLauncher(socketPath, {
    profile: match[1]?.trim(),
    id: event.session_id,
    transcript: event.transcript_path,
  });
  console.log(JSON.stringify({ decision: 'block', reason }));
  return true;
}
