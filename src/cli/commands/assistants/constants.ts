/**
 * Constants for assistants commands
 */

export const COMMAND_NAMES = {
  CHAT: 'chat'
} as const;

export const EXIT_PROMPTS = ['exit', 'quit', '/exit', '/quit'] as const;

/** Largest message `assistants chat` reads from --message-file or stdin, counted in bytes */
export const MESSAGE_INPUT_MAX_BYTES = 1024 * 1024;

export const ROLES = {
  USER: 'User',
  ASSISTANT: 'Assistant'
} as const;

export const ACTIONS = {
  UPDATE: 'update',
  CANCEL: 'cancel'
} as const;

export type MessageRole = typeof ROLES.USER | typeof ROLES.ASSISTANT;

export interface HistoryMessage {
  role: MessageRole;
  message?: string;
  message_raw?: string;
}

export const MESSAGES = {
  SHARED: {
    OPTION_VERBOSE: 'Enable verbose debug output',
    ERROR_NO_ASSISTANTS: '\n✗ No registered assistants',
    ERROR_ASSISTANT_NOT_FOUND: (id: string) => `\n✗ Assistant ${id} is not registered`,
    HINT_REGISTER: '  Run: ',
    SETUP_ASSISTANTS_COMMAND: 'codemie setup assistants',
    HINT_REGISTER_SUFFIX: ' to register assistants\n',
    HINT_SEE_ASSISTANTS: ' to see registered assistants\n',
    PROMPT_SELECT_ASSISTANT: 'Select an assistant:'
  },
  CHAT: {
    COMMAND_DESCRIPTION: 'Send a message to a registered CodeMie assistant',
    ARGUMENT_ASSISTANT_ID: 'Assistant ID (if provided, runs in single-message mode)',
    ARGUMENT_MESSAGE: 'Message to send (required when assistant-id is provided); use - to read it from stdin',
    OPTION_MESSAGE_FILE: 'Read the message text from this file; -f/--file uploads an attachment instead',
    OPTION_FILE: 'Upload a file as an attachment (can be used multiple times)',
    ERROR_MESSAGE_FILE_WITH_MESSAGE: '--message-file sets the message, so do not also pass a message or -',
    ERROR_MESSAGE_SOURCE_NEEDS_ASSISTANT:
      'A message from a file or stdin needs an assistant id. Use: codemie assistants chat <assistant-id> --message-file <path>',
    ERROR_MESSAGE_EMPTY: 'The message is empty; nothing was sent.',
    HEADER: (name: string) => `\n💬 Chat with ${name}`,
    INSTRUCTIONS: 'Type your message and press Enter. Type "/exit" or "/quit" to end the conversation.\n',
    GOODBYE: '\nGoodbye!\n',
    PROMPT_YOUR_MESSAGE: '>',
    VALIDATION_MESSAGE_EMPTY: 'Message cannot be empty',
    SPINNER_THINKING: 'Thinking...',
    FALLBACK_NO_RESPONSE: 'No response',
    ERROR_SEND_FAILED: 'Failed to send message',
    RETRY_PROMPT: 'Failed to get response. Try again or type "/exit" to quit.\n'
  },
  SETUP: {
    COMMAND_DESCRIPTION: 'Manage CodeMie assistants (view, register, unregister)',
    OPTION_PROFILE: 'Select profile to configure',
    OPTION_PROJECT: 'Filter assistants by project name',
    OPTION_ALL_PROJECTS: 'Show assistants from all projects',
    OPTION_ASSISTANT: 'Assistant identifier(s) to register, comma-separated (id, slug, or exact name); enables non-interactive mode',
    OPTION_SCOPE: 'Storage scope for non-interactive registration: global or local',
    OPTION_MODE: 'Registration mode for non-interactive registration: agent or skill',
    OPTION_YES: 'Run non-interactively; requires --assistant, --scope, --mode and --agent',
    SPINNER_FETCHING: 'Fetching assistants...',
    SUCCESS_FOUND: (count: number) => `Found ${count} assistant${count === 1 ? '' : 's'}`,
    ERROR_FETCH_FAILED: 'Failed to fetch assistants',
    NO_ASSISTANTS: '\nNo assistants found.',
    FILTERED_BY_PROJECT: (project: string) => `Filtered by project: ${project}`,
    TRY_ALL_PROJECTS: '--all-projects',
    HINT_TRY_ALL: ' to see all assistants.\n',
    PROMPT_SELECT: 'Select assistants to register (space to toggle, enter when done):',
    PROMPT_ACTION: 'What would you like to do?',
    ACTION_UPDATE: 'Update - Apply changes',
    ACTION_CANCEL: 'Cancel - Discard changes',
    NO_CHANGES_MADE: '\nNo changes made.\n',
    NO_CHANGES_TO_APPLY: '\nNo changes to apply\n',
    SPINNER_REGISTERING: (name: string) => `Registering ${name}...`,
    SPINNER_UNREGISTERING: (name: string) => `Unregistering ${name}...`,
    SUCCESS_REGISTERED: (name: string, slug: string) => `Registered ${name} as ${slug}`,
    SUCCESS_UNREGISTERED: (name: string, slug: string) => `Unregistered ${name} (${slug})`,
    ERROR_REGISTER_FAILED: (name: string) => `Failed to register ${name}`,
    ERROR_UNREGISTER_FAILED: (name: string) => `Failed to unregister ${name}`,
    SUMMARY_UPDATED: (count: number) => `\n✓ Updated ${count} assistant${count === 1 ? '' : 's'}`,
    SUMMARY_REGISTERED: (count: number) => `  Registered: ${count}`,
    SUMMARY_UNREGISTERED: (count: number) => `  Unregistered: ${count}`,
    SUMMARY_PROFILE: (profile: string) => `  Profile: ${profile}\n`,
    CURRENTLY_REGISTERED: 'Currently registered assistants:',
    PROMPT_STORAGE_SCOPE: 'Where would you like to save assistant configuration?',
    STORAGE_GLOBAL_LABEL: 'Global (~/.codemie/) - Available across all projects',
    STORAGE_LOCAL_LABEL: 'Local (.codemie/) - Only for this project',
    STORAGE_LOCAL_NOTE: 'Project-scoped assistants will override global ones for this repository.',
    SUMMARY_CONFIG_LOCATION: (location: string) => `  Config: ${location}\n`
  }
} as const;
