// Command names shared by the launcher and the UserPromptSubmit hook.
export const STREAM_COMMAND_NAME = 'codemie-switch-profile';
export const TERMINAL_PLUGIN_NAME = 'codemie-cli';
export const TERMINAL_SKILL_NAME = 'switch-profile';
export const TERMINAL_COMMAND_NAME = `${TERMINAL_PLUGIN_NAME}:${TERMINAL_SKILL_NAME}`;

export function switchPromptPattern() {
  return new RegExp(`^\\/(?:${TERMINAL_COMMAND_NAME}|${STREAM_COMMAND_NAME})(?:\\s+([\\s\\S]*))?$`);
}
