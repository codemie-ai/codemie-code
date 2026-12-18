// UserPromptSubmit receives the original input, before Claude expands the skill.
import { createConnection } from 'node:net';
import { readFileSync } from 'node:fs';
import { switchPromptPattern } from './claude-profile-commands.js';

// The plugin outlives the launcher, so without a launcher socket this hook must do nothing at all.
if (process.env.CODEMIE_CLAUDE_SWITCH_SOCKET) {
  try {
    const event = JSON.parse(readFileSync(0, 'utf8'));
    // The legacy /codemie-switch-profile name is a defensive match, not a supported terminal path.
    const match = switchPromptPattern().exec(event.prompt);
    if (match) {
      let reason = 'Profile switching is unavailable in this session.';
      const socket = createConnection(process.env.CODEMIE_CLAUDE_SWITCH_SOCKET);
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
    }
  } catch {
    // Unreadable input is not a switch request: let the prompt through.
  }
}
