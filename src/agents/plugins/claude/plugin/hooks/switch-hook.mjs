// UserPromptSubmit hook for /codemie:switch-profile. Self-contained: node builtins only.
// UserPromptSubmit receives the original input, before Claude expands the command.
import { createConnection } from 'node:net';
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

// Only the plugin's registered command. Stream-JSON sessions get no socket, so this hook stays a no-op there and the
// stream launcher handles the same /codemie:switch-profile message itself.
export const SWITCH_PATTERN = /^\/codemie:switch-profile(?:\s+([\s\S]*))?$/;

/**
 * Handle one UserPromptSubmit event. Silent no-op without a launcher socket or on unreadable input;
 * otherwise a matching prompt is forwarded to the launcher and consumed with a block decision.
 */
export async function runSwitchHook() {
  // The plugin outlives the launcher, so without a launcher socket this hook must do nothing at all.
  const socketPath = process.env.CODEMIE_CLAUDE_SWITCH_SOCKET;
  if (!socketPath) return;
  try {
    const event = JSON.parse(readFileSync(0, 'utf8'));
    const match = SWITCH_PATTERN.exec(event.prompt);
    if (!match) return;
    let reason = 'Profile switching is unavailable in this session.';
    const socket = createConnection(socketPath);
    socket.setTimeout(8000, () => socket.destroy());
    try {
      socket.write(JSON.stringify({
        profile: match[1]?.trim(),
        id: event.session_id,
        transcript: event.transcript_path,
      }) + '\n');
      let reply = '';
      for await (const chunk of socket) reply += chunk;
      if (reply) reason = JSON.parse(reply).reason;
    } catch {
      // Always consume the local command, even when the launcher has exited.
    } finally {
      socket.destroy();
      console.log(JSON.stringify({ decision: 'block', reason }));
    }
  } catch {
    // Unreadable input is not a switch request: let the prompt through.
  }
}

// Run only as the entry point, never as a side effect of being imported by a test.
function isEntryPoint() {
  try {
    return Boolean(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isEntryPoint()) await runSwitchHook();
