/**
 * Assistants Chat Command
 *
 * Send messages to registered CodeMie assistants
 */

import { Command } from 'commander';
import chalk from 'chalk';
import ora from 'ora';
import inquirer from 'inquirer';
import { type CodeMieClient, type FileToUpload } from 'codemie-sdk';
import { logger } from '@/utils/logger.js';
import { ConfigLoader } from '@/utils/config.js';
import { StorageScope } from '@/env/types.js';
import { ConfigurationError, createErrorContext, formatErrorForUser } from '@/utils/errors.js';
import { getAuthenticatedClient, promptReauthentication } from '@/utils/auth.js';
import { readMessageFile, readMessageStdin } from '@/utils/message-input.js';
import { AuthMethod, ProviderName } from '@/providers/core/types.js';
import type { CodemieAssistant, CodeMieConfigOptions } from '@/env/types.js';
import { ROLES, MESSAGES, MESSAGE_INPUT_MAX_BYTES, type HistoryMessage } from '../constants.js';
import { loadConversationHistory } from './historyLoader.js';
import { appendConversationTurn } from './historyPersister.js';
import { isExitCommand, enableVerboseMode } from './utils.js';
import type { ChatCommandOptions, SingleMessageOptions } from './types.js';
import { detectFileUploadsFromSession, readFilesFromPaths, type DetectedFile } from './claudeUploadsDetector.js';
import { detectCodexFileUploads } from './codexUploadsDetector.js';

/** Assistant label color */
const ASSISTANT_LABEL_COLOR = [177, 185, 249] as const;

/** Positional marker that reads the message from stdin */
const STDIN_MARKER = '-';

/** Stdin is abandoned after this long with no data */
const STDIN_IDLE_TIMEOUT_MS = 30_000;

/**
 * Create assistants chat command
 */
export function createAssistantsChatCommand(): Command {
  const command = new Command('chat');

  command
    .description(MESSAGES.CHAT.COMMAND_DESCRIPTION)
    .argument('[assistant-id]', MESSAGES.CHAT.ARGUMENT_ASSISTANT_ID)
    .argument('[message]', MESSAGES.CHAT.ARGUMENT_MESSAGE)
    .option('-v, --verbose', MESSAGES.SHARED.OPTION_VERBOSE)
    .option('--conversation-id <id>', 'Conversation ID for maintaining context across calls')
    .option('--load-history', 'Load conversation history from previous sessions (default: true)', true)
    .option('-f, --file <path>', MESSAGES.CHAT.OPTION_FILE, (value: string, previous: string[]) => {
      return previous ? [...previous, value] : [value];
    }, [] as string[])
    .option('--message-file <path>', MESSAGES.CHAT.OPTION_MESSAGE_FILE)
    .option('--jwt-token <token>', 'JWT bearer token for authentication (bypasses SSO)')
    .action(async (
      assistantId: string | undefined,
      message: string | undefined,
      options: ChatCommandOptions
    ) => {
      if (options.verbose) {
        enableVerboseMode();
      }

      try {
        const source = await resolveMessage(assistantId, message, options);
        await chatWithAssistant(source.assistantId, source.message, options);
      } catch (error: unknown) {
        const context = createErrorContext(error);
        logger.error('Failed to chat with assistant', context);
        console.error(formatErrorForUser(context));
        process.exit(1);
      }
    });

  return command;
}

/**
 * Resolve the message text from --message-file, stdin (`-`) or the literal argument.
 * Runs before any config or network work, so a bad source fails fast with exit 1.
 */
async function resolveMessage(
  assistantId: string | undefined,
  message: string | undefined,
  options: ChatCommandOptions
): Promise<{ assistantId: string | undefined; message: string | undefined }> {
  const messageFile = options.messageFile;

  if (messageFile !== undefined && message !== undefined) {
    throw new ConfigurationError(MESSAGES.CHAT.ERROR_MESSAGE_FILE_WITH_MESSAGE);
  }

  const readsFromSource =
    messageFile !== undefined || message === STDIN_MARKER || assistantId === STDIN_MARKER;
  if (!readsFromSource) {
    return { assistantId, message };
  }

  if (!assistantId || assistantId === STDIN_MARKER) {
    throw new ConfigurationError(MESSAGES.CHAT.ERROR_MESSAGE_SOURCE_NEEDS_ASSISTANT);
  }

  const text = messageFile !== undefined
    ? await readMessageFile(messageFile, MESSAGE_INPUT_MAX_BYTES)
    : await readMessageStdin({
        maxBytes: MESSAGE_INPUT_MAX_BYTES,
        idleTimeoutMs: STDIN_IDLE_TIMEOUT_MS,
        isTTY: Boolean(process.stdin.isTTY),
      });

  if (text.trim().length === 0) {
    throw new ConfigurationError(MESSAGES.CHAT.ERROR_MESSAGE_EMPTY);
  }

  return { assistantId, message: text };
}

/**
 * Chat with CodeMie assistant
 */
async function chatWithAssistant(
  assistantId: string | undefined,
  message: string | undefined,
  options: ChatCommandOptions
): Promise<void> {
  const workingDir = process.cwd();
  const config = await ConfigLoader.load(workingDir);
  const [globalAssistants, localAssistants] = await Promise.all([
    ConfigLoader.loadAssistantsByScope(StorageScope.GLOBAL, workingDir).catch(() => [] as CodemieAssistant[]),
    ConfigLoader.loadAssistantsByScope(StorageScope.LOCAL, workingDir).catch(() => [] as CodemieAssistant[]),
  ]);
  const registeredAssistants = [...globalAssistants, ...localAssistants];

  const jwtToken = options.jwtToken ?? process.env.CODEMIE_JWT_TOKEN;
  if (jwtToken) {
    config.authMethod = AuthMethod.JWT;
    config.provider = ProviderName.BEARER_AUTH;
    config.jwtConfig = { ...config.jwtConfig, token: jwtToken };
  }
  const client: CodeMieClient = await getAuthenticatedClient(config);

  const conversationId = options.conversationId || process.env.CODEMIE_SESSION_ID;
  const isExplicitConversationId = !!options.conversationId;

  // Collect files from session and CLI paths
  let detectedFiles: DetectedFile[] = [];

  // 1. Detect files from the agent session.
  // CODEMIE_AGENT selects the detection strategy:
  //   - 'codex': scan Codex rollout JSONL by CWD match (Codex hooks are non-functional)
  //   - default: read Claude session JSONL via CODEMIE_SESSION_ID → correlation → agentSessionFile
  const agentName = process.env.CODEMIE_AGENT;
  if (agentName === 'codex') {
    detectedFiles = await detectCodexFileUploads({ cwd: process.cwd(), quiet: false });
  } else {
    const claudeSessionId = process.env.CODEMIE_SESSION_ID;
    if (claudeSessionId) {
      detectedFiles = await detectFileUploadsFromSession(claudeSessionId, { quiet: false });
    }
  }

  // 2. Read files from --file paths (if provided)
  if (options.file && options.file.length > 0) {
    const filesFromPaths = await readFilesFromPaths(options.file, { quiet: false });
    detectedFiles = [...detectedFiles, ...filesFromPaths];
  }

  if (assistantId && message) { // Single-message mode (for Claude Code)
    const assistant = findAssistant(registeredAssistants, assistantId);
    await sendSingleMessage(
      client,
      assistant,
      message,
      { quiet: true },
      config,
      conversationId,
      options.loadHistory,
      detectedFiles,
      isExplicitConversationId
    );
  } else {
    const assistant = await promptAssistantSelection(registeredAssistants);
    await interactiveChat(client, assistant, config, conversationId, options.loadHistory, detectedFiles, isExplicitConversationId);
  }
}

/**
 * Find assistant by ID or exit with error
 */
function findAssistant(assistants: CodemieAssistant[], assistantId: string): CodemieAssistant {
  if (assistants.length === 0) {
    console.log(
      chalk.dim(MESSAGES.SHARED.HINT_REGISTER) +
      chalk.cyan(MESSAGES.SHARED.SETUP_ASSISTANTS_COMMAND) +
      chalk.dim(MESSAGES.SHARED.HINT_REGISTER_SUFFIX)
    );
    process.exit(1);
  }

  const assistant = assistants.find(a => a.id === assistantId);
  if (!assistant) {
    console.error(chalk.red(MESSAGES.SHARED.ERROR_ASSISTANT_NOT_FOUND(assistantId)));
    console.log(
      chalk.dim(MESSAGES.SHARED.HINT_REGISTER) +
      chalk.cyan(MESSAGES.SHARED.SETUP_ASSISTANTS_COMMAND) +
      chalk.dim(MESSAGES.SHARED.HINT_SEE_ASSISTANTS)
    );
    process.exit(1);
  }
  return assistant;
}

/**
 * Prompt user to select an assistant
 */
async function promptAssistantSelection(assistants: CodemieAssistant[]): Promise<CodemieAssistant> {
  if (assistants.length === 0) {
    console.error(chalk.red(MESSAGES.SHARED.ERROR_NO_ASSISTANTS));
    console.log(
      chalk.dim(MESSAGES.SHARED.HINT_REGISTER) +
      chalk.cyan(MESSAGES.SHARED.SETUP_ASSISTANTS_COMMAND) +
      chalk.dim(MESSAGES.SHARED.HINT_REGISTER_SUFFIX)
    );
    process.exit(1);
  }

  const choices = assistants.map(assistant => ({
    name: `${assistant.name} ${chalk.dim(`(/${assistant.slug})`)}`,
    value: assistant.id
  }));

  const { selectedId } = await inquirer.prompt<{ selectedId: string }>([
    {
      type: 'list',
      name: 'selectedId',
      message: MESSAGES.SHARED.PROMPT_SELECT_ASSISTANT,
      choices
    }
  ]);

  return findAssistant(assistants, selectedId);
}

/**
 * Interactive chat session with conversation history
 */
async function interactiveChat(
  client: CodeMieClient,
  assistant: CodemieAssistant,
  config: CodeMieConfigOptions,
  conversationId?: string,
  loadHistory: boolean = true,
  detectedFiles: DetectedFile[] = [],
  isExplicitConversationId: boolean = false
): Promise<void> {
  const history: HistoryMessage[] = loadHistory
    ? await loadConversationHistory(conversationId, config)
    : [];

  if (history.length > 0) {
    logger.debug('Loaded conversation history', {
      conversationId,
      messageCount: history.length
    });
    console.log(chalk.dim(`Loaded ${history.length} previous message(s)\n`));
  }

  console.log(chalk.bold.cyan(MESSAGES.CHAT.HEADER(assistant.name)));
  console.log(chalk.dim(MESSAGES.CHAT.INSTRUCTIONS));

  // Chat loop - files are only sent with the first message
  let pendingFiles = detectedFiles;
  while (true) {
    const { message } = await inquirer.prompt<{ message: string }>([
      {
        type: 'input',
        name: 'message',
        message: MESSAGES.CHAT.PROMPT_YOUR_MESSAGE,
        prefix: '',
        validate: (input: string) => input.trim().length > 0 || MESSAGES.CHAT.VALIDATION_MESSAGE_EMPTY
      }
    ]);

    if (isExitCommand(message)) {
      console.log(chalk.dim(MESSAGES.CHAT.GOODBYE));
      break;
    }

    const spinner = ora(MESSAGES.CHAT.SPINNER_THINKING).start();

    try {
      const response = await sendMessageWithHistory(client, assistant, message, history, conversationId, pendingFiles);
      spinner.stop();

      const fileNamesForTurn = pendingFiles.map(f => f.fileName);
      pendingFiles = [];

      console.log(
        chalk.rgb(...ASSISTANT_LABEL_COLOR)(`[Assistant @${assistant.slug}]`),
        response || MESSAGES.CHAT.FALLBACK_NO_RESPONSE
      );
      console.log('');

      history.push(
        { role: ROLES.USER, message },
        { role: ROLES.ASSISTANT, message: response }
      );

      if (isExplicitConversationId && conversationId) {
        await appendConversationTurn(conversationId, message, response, fileNamesForTurn);
      }
    } catch (error) {
      spinner.fail(chalk.red(MESSAGES.CHAT.ERROR_SEND_FAILED));
      await handleChatError(error, config);
      console.log(chalk.yellow(MESSAGES.CHAT.RETRY_PROMPT));
    }
  }
}

/**
 * Send a single message (for Claude Code skills in quiet mode)
 */
async function sendSingleMessage(
  client: CodeMieClient,
  assistant: CodemieAssistant,
  message: string,
  options: SingleMessageOptions,
  config: CodeMieConfigOptions,
  conversationId?: string,
  loadHistory: boolean = true,
  detectedFiles: DetectedFile[] = [],
  isExplicitConversationId: boolean = false
): Promise<void> {
  try {
    const history = loadHistory ? await loadConversationHistory(conversationId, config) : [];

    if (history.length > 0) {
      logger.debug('Loaded conversation history for single message', {
        conversationId,
        messageCount: history.length
      });
    }

    const response = await sendMessageWithHistory(client, assistant, message, history, conversationId, detectedFiles);

    if (options.quiet) {
      console.log(response || MESSAGES.CHAT.FALLBACK_NO_RESPONSE);
    } else {
      console.log('\n' + chalk.bold.cyan(`${assistant.name}:`));
      console.log(response || MESSAGES.CHAT.FALLBACK_NO_RESPONSE);
      console.log('');
    }

    if (isExplicitConversationId && conversationId && response) {
      await appendConversationTurn(
        conversationId,
        message,
        response,
        detectedFiles.map(f => f.fileName)
      );
    }
  } catch (error) {
    await handleChatError(error, config);
    throw error;
  }
}

/**
 * Upload files to CodeMie platform via SDK
 */
async function uploadFilesToCodeMie(
  client: CodeMieClient,
  files: DetectedFile[]
): Promise<string[]> {
  if (files.length === 0) {
    return [];
  }

  logger.debug('[chat] Uploading files to CodeMie', {
    fileCount: files.length,
    fileNames: files.map(f => f.fileName)
  });

  try {
    // Convert DetectedFile[] to SDK FileToUpload[] format
    const filesToUpload: FileToUpload[] = files.map(f => ({
      name: f.fileName,
      content: Buffer.from(f.data, 'base64'),
      mimeType: f.mediaType
    }));

    // Upload via SDK bulk endpoint
    const response = await client.files.bulkUpload(filesToUpload);

    // Check for failed files
    if (response.failed_files && Object.keys(response.failed_files).length > 0) {
      logger.warn('[chat] Some files failed to upload', {
        failedFiles: response.failed_files
      });

      // Log warnings to console
      Object.entries(response.failed_files).forEach(([name, error]) => {
        console.log(chalk.yellow(`⚠ Failed to upload ${name}: ${error}`));
      });
    }

    // Extract file URLs from successful uploads
    const fileUrls = response.files.map(f => f.file_url);

    logger.info('[chat] Files uploaded successfully', {
      successCount: fileUrls.length,
      failedCount: Object.keys(response.failed_files || {}).length
    });

    console.log(chalk.green(`✓ Uploaded ${fileUrls.length} file(s) to CodeMie`));

    return fileUrls;

  } catch (error) {
    logger.error('[chat] Failed to upload files', { error });
    console.log(chalk.yellow('⚠ File upload failed, continuing without attachments'));
    return [];
  }
}

/**
 * Send message to assistant with conversation history
 */
async function sendMessageWithHistory(
  client: CodeMieClient,
  assistant: CodemieAssistant,
  message: string,
  history: HistoryMessage[],
  conversationId?: string,
  detectedFiles: DetectedFile[] = []
): Promise<string> {
  logger.debug('Sending message to assistant', {
    assistantId: assistant.id,
    assistantName: assistant.name,
    messageLength: message.length,
    historyLength: history.length,
    conversationId,
    fileCount: detectedFiles.length
  });

  let fileUrls: string[] = [];
  if (detectedFiles.length > 0) {
    fileUrls = await uploadFilesToCodeMie(client, detectedFiles);
  }

  const response = await client.assistants.chat(assistant.id, {
    conversation_id: conversationId,
    text: message,
    content_raw: message,
    history,
    stream: false,
    save_history: false,
    file_names: fileUrls.length > 0 ? fileUrls : undefined
  });

  return (response.generated as string) ?? '';
}

/**
 * Handle chat errors with proper context
 */
async function handleChatError(error: unknown, config: CodeMieConfigOptions): Promise<void> {
  const context = createErrorContext(error);
  logger.error('Assistant chat API call failed', context);

  if (error instanceof Error && (error.message.includes('401') || error.message.includes('403'))) {
    await promptReauthentication(config);
  }
}
