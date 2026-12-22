/**
 * Claude Session Adapter
 *
 * Parses Claude Code session files from $CLAUDE_CONFIG_DIR/projects (default ~/.claude/projects).
 * Extracts metrics and preserves messages for processors.
 */

import { join, dirname, basename, resolve } from 'path';
import { homedir } from 'os';
import { createReadStream, existsSync, realpathSync } from 'fs';
import { createInterface } from 'readline';
import { open, readdir, readFile, stat } from 'fs/promises';
import { latestRecordTime, type SessionAdapter, type ParsedSession, type AggregatedResult } from '../../core/session/BaseSessionAdapter.js';
import type { SessionDiscoveryOptions, SessionDescriptor } from '../../core/session/discovery-types.js';
import type { SessionProcessor, ProcessingContext } from '../../core/session/BaseProcessor.js';
import type { ClaudeMessage, ContentItem } from './claude-message-types.js';
import type { AgentMetadata } from '../../core/types.js';
import { readJSONLTolerant } from '../../core/session/utils/jsonl-reader.js';
import { logger } from '../../../utils/logger.js';
import { MetricsProcessor } from './session/processors/claude.metrics-processor.js';
import { ConversationsProcessor } from './session/processors/claude.conversations-processor.js';
import { SessionStore } from '../../core/session/SessionStore.js';
import type { Session } from '../../core/session/types.js';
import { nextRecordStartInDirectory } from '../../core/session/next-record-start.js';
import { getCodemiePath } from '../../../utils/paths.js';
import { applyClaudeBaseline } from './session/claude-baseline.js';
import { extractClaudeFileOperation, type ClaudeFileOperation } from './session/claude-file-operation.js';
import { collectToolOutcomes, extractNamedInvocations } from './session/claude-named-invocations.js';
import { isCountedTranscriptLine, keepFirstAcrossCompaction } from './session/transcript-lines.js';

/** When a transcript began: its first event's timestamp, else the file's last-write time. */
async function transcriptStartTime(path: string, fallbackMs: number): Promise<number> {
  let handle;
  try {
    handle = await open(path, 'r');
    const buffer = Buffer.alloc(16384);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const firstLine = buffer.toString('utf-8', 0, bytesRead).split('\n')[0];
    const match = /"timestamp"\s*:\s*"([^"]+)"/.exec(firstLine);
    const parsed = match ? Date.parse(match[1]) : NaN;
    return Number.isNaN(parsed) ? fallbackMs : parsed;
  } catch {
    return fallbackMs;
  } finally {
    await handle?.close();
  }
}

/** The `entrypoint` values an ACP run's transcripts carry; other Claude clients ('cli', 'claude-vscode', 'claude-desktop', ...) write to the same projects directory. */
const ACP_ENTRYPOINTS: ReadonlySet<string> = new Set(['sdk-cli', 'sdk-ts']);

/**
 * The top-level `entrypoint` of the first event that carries one ('sdk-cli' / 'sdk-ts' ACP, 'cli'
 * terminal, 'claude-vscode', ...); undefined when no event does. It is not on the first line (a
 * queue-operation line comes first) and follows `message` on a line, so the file is read line by
 * line, however long a prompt is, and the stream is closed as soon as one is found.
 */
async function transcriptEntrypoint(path: string): Promise<string | undefined> {
  const stream = createReadStream(path, { encoding: 'utf-8' });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      if (!line.includes('"entrypoint"')) continue;
      try {
        const entrypoint = (JSON.parse(line) as { entrypoint?: unknown }).entrypoint;
        if (typeof entrypoint === 'string') return entrypoint;
      } catch {
        // an unparsable (torn) line carries no entrypoint
      }
    }
    return undefined;
  } catch {
    return undefined;
  } finally {
    lines.close();
    stream.destroy();
  }
}

/**
 * The transcript paths named by CodeMie records and ownership markers of sessions other than
 * `sessionId`, read from the files last written at or after `since` (the run's start).
 *
 * Skipping the older files is safe: a record or marker names a transcript only once it exists, and
 * the file is rewritten whenever its content changes, so one last written before `since` can name
 * only transcripts that began before `since` — which the run's window already excludes. The next-record
 * scan applies the same rule. (It would not hold if the system clock were set back after the write.)
 */
async function claimedTranscripts(sessionId: string, since: number): Promise<Set<string>> {
  const claimed = new Set<string>();
  const sessionsDir = getCodemiePath('sessions');
  let names: string[];
  try {
    names = (await readdir(sessionsDir)).filter((name) => name.endsWith('.json'));
  } catch {
    return claimed;
  }
  for (const name of names) {
    try {
      const info = await stat(join(sessionsDir, name));
      if (info.mtimeMs < since) continue;
      if (name.endsWith('-codemie-marker.json')) {
        const marker = JSON.parse(await readFile(join(sessionsDir, name), 'utf-8')) as { transcriptPath?: string; codemieSessionId?: string };
        if (marker.transcriptPath && marker.codemieSessionId !== sessionId) claimed.add(marker.transcriptPath);
        continue;
      }
      const other = JSON.parse(await readFile(join(sessionsDir, name), 'utf-8')) as Session;
      const file = other.correlation?.agentSessionFile;
      if (file && other.sessionId !== sessionId) claimed.add(file);
    } catch {
      // An unreadable record claims nothing
    }
  }
  return claimed;
}

/**
 * Where a record's run window ends (exclusive), or undefined when nothing bounds it. A run ends at
 * the next claude-acp record in its directory, live or stranded alike: another agent starting
 * meanwhile does not end it, and its hooks may have gone quiet before a later chat. A stranded
 * (hard-killed) run has no end of its own, so it also ends at its last recorded activity when it
 * has any beyond its start.
 */
async function windowEnd(record: Session, stranded: boolean): Promise<number | undefined> {
  const nextStart = await nextRecordStartInDirectory(record);
  let activityBound: number | undefined;
  if (stranded) {
    const { lastRecordedActivityAt } = await import('../../core/session/stale-session-reconciliation.js');
    const lastActivity = await lastRecordedActivityAt(record);
    activityBound = lastActivity > record.startTime ? lastActivity + 1 : undefined;
  }
  return nextStart === undefined ? activityBound : activityBound === undefined ? nextStart : Math.min(nextStart, activityBound);
}

/**
 * The transcripts of `names` that began in the window [start, until) and were written by an ACP
 * client. Every file is opened to read its start time and entrypoint; the counts feed the log line.
 */
async function selectInWindow(
  dir: string,
  names: string[],
  start: number,
  until: number | undefined
): Promise<{ inWindow: Array<{ path: string; time: number }>; outside: number; otherClientSkipped: number }> {
  const inWindow: Array<{ path: string; time: number }> = [];
  let outside = 0;
  let otherClientSkipped = 0;
  for (const name of names) {
    const path = join(dir, name);
    const info = await stat(path).catch(() => null);
    if (!info) continue;
    const time = await transcriptStartTime(path, info.mtimeMs);
    if (time < start || (until !== undefined && time >= until)) {
      outside++;
      continue;
    }
    // Other Claude clients share the project directory; only an ACP entrypoint (or none, for older transcripts) is a run's
    const entrypoint = await transcriptEntrypoint(path);
    if (entrypoint !== undefined && !ACP_ENTRYPOINTS.has(entrypoint)) {
      otherClientSkipped++;
      continue;
    }
    inWindow.push({ path, time });
  }
  return { inWindow, outside, otherClientSkipped };
}

/**
 * Best-effort decode of a Claude Code project directory name back to a filesystem path.
 * Claude encodes the cwd by replacing every '/' with '-'; the encoding is lossy when the
 * original path contains '-', so this is only a hint (exact cwd is read from session messages).
 */
export function decodeClaudeProjectDir(encoded: string): string {
  return '/' + encoded.replace(/^-+/, '').replace(/-/g, '/');
}

/**
 * The directory name Claude Code uses under projects/ for a cwd: the realpath (the input when it
 * does not exist) with every non-alphanumeric character replaced by '-'.
 */
export function encodeClaudeProjectDir(cwd: string): string {
  let resolved = cwd;
  try {
    resolved = realpathSync(cwd);
  } catch {
    // A cwd that no longer exists is encoded as given
  }
  return resolved.replace(/[^a-zA-Z0-9]/g, '-');
}

/**
 * Claude session adapter implementation.
 * Parses Claude-specific JSONL format into unified ParsedSession.
 * Orchestrates multiple processors that transform messages.
 *
 * ENCAPSULATION: Processors are managed internally, not exposed to plugin.
 */
export class ClaudeSessionAdapter implements SessionAdapter {
  readonly agentName = 'claude';
  private processors: SessionProcessor[] = [];
  private readonly metricsProcessor = new MetricsProcessor();
  private readonly conversationsProcessor = new ConversationsProcessor();

  constructor(private readonly metadata: AgentMetadata) {
    if (!metadata.dataPaths?.home) {
      throw new Error('Agent metadata must provide dataPaths.home');
    }

    // Initialize and register processors internally
    // Processors run in priority order: metrics (1), conversations (2)
    this.initializeProcessors();
  }

  /**
   * Initialize processors for this adapter.
   * INTERNAL: Processors are an implementation detail of the adapter.
   */
  private initializeProcessors(): void {
    // Register metrics processor (priority 1)
    this.registerProcessor(this.metricsProcessor);

    // Register conversations processor (priority 2)
    this.registerProcessor(this.conversationsProcessor);

    logger.debug(`[claude-adapter] Initialized ${this.processors.length} processors`);
  }

  /**
   * Respect the same config directory as Claude Code so isolated profiles are discoverable.
   */
  private getProjectsDir(): string | null {
    const configDir = process.env.CLAUDE_CONFIG_DIR;
    if (configDir) {
      return resolve(configDir, 'projects');
    }

    const home = this.metadata.dataPaths?.home;
    if (!home) {
      return null;
    }
    return join(homedir(), home, 'projects');
  }

  /**
   * Find the transcripts of a record that names none, read-only: the `*.jsonl` files of the projects
   * directory of the record's working directory that began within its run window (at or after
   * its start, before the next claude-acp record in that directory, and for a stranded run also before its last
   * recorded activity), minus files another record already names. Sorted by time; empty when none.
   */
  async locateTranscript(record: Session, options: { stranded?: boolean } = {}): Promise<string[]> {
    // Only an ACP run has no hook to name its transcript; a plain claude record keeps its hook-driven path
    if (record.agentName !== 'claude-acp') return [];
    const projectsDir = this.getProjectsDir();
    const encoded = encodeClaudeProjectDir(record.workingDirectory);
    const dir = projectsDir ? join(projectsDir, encoded) : undefined;
    logger.debug(`[claude-locate] cwd=${record.workingDirectory} encoded=${encoded} dir=${dir ?? 'n/a'}`);
    if (!dir || !existsSync(dir)) {
      logger.debug('[claude-locate] project directory does not exist');
      return [];
    }

    let names: string[];
    try {
      names = (await readdir(dir)).filter((name) => name.endsWith('.jsonl'));
    } catch {
      return [];
    }

    const until = await windowEnd(record, options.stranded === true);
    const { inWindow, outside, otherClientSkipped } = await selectInWindow(dir, names, record.startTime, until);

    // Nothing in the window: nothing to exclude, so no record is read
    const claimed = inWindow.length === 0 ? new Set<string>() : await claimedTranscripts(record.sessionId, record.startTime);
    const found = inWindow
      .filter(({ path }) => !claimed.has(path))
      .sort((a, b) => a.time - b.time || a.path.localeCompare(b.path))
      .map(({ path }) => path);
    logger.debug(
      `[claude-locate] files=${names.length} found=${found.length} outsideWindow=${outside} otherClientSkipped=${otherClientSkipped} claimed=${inWindow.length - found.length}`
    );
    return found;
  }

  /**
   * Discover native Claude Code sessions under the selected config directory’s projects/<encoded-cwd>/<uuid>.jsonl.
   *
   * Each project directory name is the cwd with path separators replaced by '-'. That encoding
   * is lossy (paths containing '-' are ambiguous), so the returned `projectPath` is a best-effort
   * hint — callers that need the exact cwd should read it from the parsed session messages.
   */
  async discoverSessions(options?: SessionDiscoveryOptions): Promise<SessionDescriptor[]> {
    const projectsDir = this.getProjectsDir();
    if (!projectsDir || !existsSync(projectsDir)) {
      logger.debug('[claude-discovery] projects directory not found (Claude Code not run yet)');
      return [];
    }

    const maxAgeMs = (options?.maxAgeDays ?? 30) * 24 * 60 * 60 * 1000;
    const cutoffMs = Date.now() - maxAgeMs;

    let projectDirs: string[];
    try {
      projectDirs = await readdir(projectsDir);
    } catch {
      return [];
    }

    const results: SessionDescriptor[] = [];
    await Promise.all(
      projectDirs.map(async (encoded) => {
        const dirPath = join(projectsDir, encoded);
        let files: string[];
        try {
          files = await readdir(dirPath);
        } catch {
          return; // not a directory / unreadable
        }
        await Promise.all(
          files.map(async (file) => {
            if (!file.endsWith('.jsonl')) {
              return;
            }
            const filePath = join(dirPath, file);
            try {
              const st = await stat(filePath);
              if (!st.isFile()) {
                return;
              }
              const mtime = st.mtime.getTime();
              if (mtime < cutoffMs) {
                return; // older than the window
              }
              results.push({
                sessionId: basename(file, '.jsonl'),
                filePath,
                projectPath: decodeClaudeProjectDir(encoded),
                createdAt: mtime,
                updatedAt: mtime,
                agentName: 'claude',
              });
            } catch {
              // skip unreadable file
            }
          })
        );
      })
    );

    let out = results;
    if (options?.cwd) {
      const want = options.cwd.replace(/\/+$/, '');
      out = out.filter((r) => (r.projectPath ?? '').replace(/\/+$/, '') === want);
    }
    out.sort((a, b) => b.createdAt - a.createdAt); // newest first
    if (options?.limit && options.limit > 0) {
      out = out.slice(0, options.limit);
    }
    return out;
  }

  /**
   * Collapse records that repeat the same `uuid`, keeping the LAST occurrence.
   * Claude Desktop (3p) re-writes the user message after session init/status
   * events; the later copy sits right before the assistant reply and is the real
   * turn-start. Keeping it (and dropping the earlier echo) lets turn-splitting
   * pair user+assistant correctly. Messages without a uuid are kept; this is a
   * no-op for well-formed transcripts (each uuid appears once).
   * `messages` is read by the metrics processor, `extractMetrics` and the
   * `codemie analytics` / cost readers; the conversation sync reads
   * `conversationMessages` instead.
   */
  private dedupeByUuid(messages: ClaudeMessage[]): ClaudeMessage[] {
    const lastIndex = new Map<string, number>();
    messages.forEach((message, index) => {
      if (message.uuid) lastIndex.set(message.uuid, index);
    });
    return messages.filter(
      (message, index) => !message.uuid || lastIndex.get(message.uuid) === index
    );
  }

  /**
   * Parse Claude session file to unified format.
   * Extracts both raw messages (for conversations) and metrics (for metrics processor).
   * CRITICAL: Discovers and parses ALL sub-agent files to avoid duplicate file reading.
   */
  async parseSessionFile(filePath: string, sessionId: string): Promise<ParsedSession> {
    try {
      // Read main session JSONL file: `messages` (keep-last, for metrics, `extractMetrics`,
      // the `codemie analytics` / cost readers) and `conversationMessages` (for the conversation sync)
      const counted = (await readJSONLTolerant<ClaudeMessage>(filePath, '[Claude]')).filter(isCountedTranscriptLine);
      const messages = this.dedupeByUuid(counted);
      const conversationMessages = keepFirstAcrossCompaction(counted);

      // Handle empty files gracefully (new sessions, in-progress, corrupted files)
      if (messages.length === 0) {
        logger.debug(`[claude-adapter] Session file is empty: ${filePath}`);
        return {
          sessionId,
          agentName: this.metadata.displayName || 'claude',
          metadata: {
            projectPath: filePath,
            createdAt: undefined,
            updatedAt: undefined
          },
          messages: [],
          conversationMessages: [],
          metrics: {
            tools: {},
            toolStatus: {},
            fileOperations: []
          }
        };
      }

      // Extract timestamps from first/last messages that have them
      let createdAt: string | undefined;
      let updatedAt: string | undefined;

      // Find first message with timestamp
      for (const message of messages) {
        if (message.timestamp) {
          createdAt = message.timestamp;
          break;
        }
      }

      // Find last message with timestamp (iterate backwards)
      for (let i = messages.length - 1; i >= 0; i--) {
        if (messages[i].timestamp) {
          updatedAt = messages[i].timestamp;
          break;
        }
      }

      // Extract metadata from session
      const metadata = {
        projectPath: filePath,
        createdAt,
        updatedAt
      };

      // Extract metrics from messages
      const metrics = this.extractMetrics(messages);

      // CRITICAL: Discover and parse ALL sub-agent files
      const subagentFiles = await this.findSubagentFiles(filePath);
      const subagents: Array<{
        agentId: string;
        slug?: string;
        filePath: string;
        messages: unknown[];
        toolUseId?: string;
        agentType?: string;
        parentAgentId?: string;
        spawnDepth?: number;
        requestShape?: string;
        requestNonInteractive?: boolean;
      }> = [];
      // An unreadable subagents directory hides sub-agents that may still be emitted later.
      let subagentsIncomplete = subagentFiles === null;

      for (const subagentFile of subagentFiles ?? []) {
        try {
          const subagentMessages = this.dedupeByUuid(
            (await readJSONLTolerant<ClaudeMessage>(subagentFile.filePath, '[Claude]')).filter(isCountedTranscriptLine)
          );
          subagents.push({
            agentId: subagentFile.agentId,
            filePath: subagentFile.filePath,
            messages: subagentMessages,
            toolUseId: subagentFile.toolUseId,
            agentType: subagentFile.agentType,
            parentAgentId: subagentFile.parentAgentId,
            spawnDepth: subagentFile.spawnDepth,
            requestShape: subagentFile.requestShape,
            requestNonInteractive: subagentFile.requestNonInteractive,
          });

          logger.debug(
            `[claude-adapter] Parsed sub-agent ${subagentFile.agentId}: ${subagentMessages.length} messages`
          );
        } catch (error) {
          logger.warn(
            `[claude-adapter] Failed to parse sub-agent file ${subagentFile.filePath}:`,
            error
          );
          subagentsIncomplete = true;
          // Continue with other sub-agents even if one fails
        }
      }

      logger.debug(
        `[claude-adapter] Parsed session ${sessionId}: ${messages.length} main messages, ` +
        `${subagents.length} sub-agent${subagents.length !== 1 ? 's' : ''}`
      );

      return {
        sessionId,
        agentName: this.metadata.displayName || 'claude',
        metadata,
        messages,  // Keep-last view for metrics, extractMetrics and the codemie analytics / cost readers
        conversationMessages,  // Read by the conversation sync
        recordTimes: messages.map((message) => message.timestamp),
        subagents: subagents.length > 0 ? subagents : undefined, // Include sub-agents if any
        ...(subagentsIncomplete && { subagentsIncomplete }),
        metrics    // Extracted metrics for metrics processor
      };

    } catch (error) {
      logger.error(`[claude-adapter] Failed to parse session file ${filePath}:`, error);
      throw error;
    }
  }

  /**
   * Extract metrics data from Claude messages.
   * Aggregates tokens, tools, and file operations.
   *
   * Public so a caller that normalizes a non-standard transcript after parsing — Claude Desktop's
   * Cowork audit log, which names the tool result `tool_use_result` — can re-run extraction over
   * the corrected messages instead of duplicating this logic.
   */
  extractMetrics(messages: ClaudeMessage[]) {
    const toolCounts: Record<string, number> = {};
    const toolStatus: Record<string, { success: number; failure: number }> = {};
    const fileOperations: ClaudeFileOperation[] = [];

    // tool_use_id → isError, and tool_use_id → the rich toolUseResult carried on the user
    // message that holds the matching tool_result (this is where file paths + diffs live).
    const toolResultsMap = new Map<string, boolean>();
    const toolUseResultMap = new Map<string, unknown>();

    for (const msg of messages) {
      if (msg.message?.content && Array.isArray(msg.message.content)) {
        for (const item of msg.message.content as ContentItem[]) {
          if (item.type === 'tool_result' && item.tool_use_id) {
            const isError = (item as { is_error?: boolean }).is_error === true || item.isError === true;
            toolResultsMap.set(item.tool_use_id, isError);
            if (msg.toolUseResult) {
              toolUseResultMap.set(item.tool_use_id, msg.toolUseResult);
            }
          }
        }
      }
    }

    // Aggregate tools, status, and file operations from the assistant tool_use blocks.
    for (const msg of messages) {
      if (!(msg.message?.content && Array.isArray(msg.message.content))) {
        continue;
      }
      for (const item of msg.message.content as ContentItem[]) {
        if (item.type !== 'tool_use' || !item.name || !item.id) {
          continue;
        }
        toolCounts[item.name] = (toolCounts[item.name] || 0) + 1;
        if (!toolStatus[item.name]) {
          toolStatus[item.name] = { success: 0, failure: 0 };
        }

        if (!toolResultsMap.has(item.id)) {
          continue; // unresolved tool — no status / file op yet
        }
        if (toolResultsMap.get(item.id)) {
          toolStatus[item.name].failure++;
          continue;
        }
        toolStatus[item.name].success++;
        // Use the shared extractor so re-parsed sessions get the same file ops + line counts
        // (linesAdded/linesRemoved) as live-tracked ones.
        const fileOp = extractClaudeFileOperation(
          item.name,
          (item as { input?: unknown }).input,
          toolUseResultMap.get(item.id)
        );
        if (fileOp) {
          fileOperations.push(fileOp);
        }
      }
    }

    // Named invocations (skill/agent/command names) via the shared extractor, so re-parsed
    // native sessions surface the same data the live MetricsProcessor records.
    const named = extractNamedInvocations(messages, collectToolOutcomes(messages));

    return {
      tools: toolCounts,
      toolStatus,
      fileOperations,
      ...(Object.keys(named.skillInvocations).length > 0 && { skillInvocations: named.skillInvocations }),
      ...(Object.keys(named.agentInvocations).length > 0 && { agentInvocations: named.agentInvocations }),
      ...(Object.keys(named.commandInvocations).length > 0 && { commandInvocations: named.commandInvocations })
    };
  }

  /**
   * Find all agent-*.jsonl files in the subagents directory
   * @param sessionFilePath - Path to the main session file
   * @returns Array of sub-agent file info; `[]` when the directory is absent, `null` when it exists
   * but cannot be listed
   */
  private async findSubagentFiles(sessionFilePath: string): Promise<Array<{
    agentId: string;
    filePath: string;
    toolUseId?: string;
    agentType?: string;
    parentAgentId?: string;
    spawnDepth?: number;
    requestShape?: string;
    requestNonInteractive?: boolean;
  }> | null> {
    const parentDir = dirname(sessionFilePath);
    const filename = basename(sessionFilePath);
    const sessionId = filename.replace('.jsonl', '');

    // Look in {parentDir}/{sessionId}/subagents/
    const subagentsDir = join(parentDir, sessionId, 'subagents');

    let files: string[];
    try {
      files = await readdir(subagentsDir);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        logger.debug(`[claude-adapter] Subagents directory not found: ${subagentsDir}`);
        return [];
      }
      logger.warn(`[claude-adapter] Failed to list subagents directory ${subagentsDir} (${code}):`, error);
      return null;
    }

    // Find all agent-*.jsonl files
    const agentFiles = await Promise.all(
      files
        .filter(f => f.startsWith('agent-') && f.endsWith('.jsonl'))
        .map(f => this.readSubagentFile(subagentsDir, f))
    );

    logger.debug(
      `[claude-adapter] Found ${agentFiles.length} sub-agent file${agentFiles.length !== 1 ? 's' : ''} ` +
      `for session ${sessionId}`
    );

    return agentFiles;
  }

  /** One sub-agent transcript with the fields of its `.meta.json` sidecar, when that is present and readable. */
  private async readSubagentFile(subagentsDir: string, f: string) {
    const agentId = f.replace('agent-', '').replace('.jsonl', '');
    const filePath = join(subagentsDir, f);
    let toolUseId: string | undefined;
    let agentType: string | undefined;
    let parentAgentId: string | undefined;
    let spawnDepth: number | undefined;
    let requestShape: string | undefined;
    let requestNonInteractive: boolean | undefined;
    try {
      const metaRaw = JSON.parse(
        await readFile(join(subagentsDir, f.replace('.jsonl', '.meta.json')), 'utf-8')
      );
      if (typeof metaRaw.toolUseId === 'string') toolUseId = metaRaw.toolUseId;
      if (typeof metaRaw.agentType === 'string') agentType = metaRaw.agentType;
      if (typeof metaRaw.parentAgentId === 'string') parentAgentId = metaRaw.parentAgentId;
      if (typeof metaRaw.spawnDepth === 'number') spawnDepth = metaRaw.spawnDepth;
      if (typeof metaRaw.requestShape === 'string') requestShape = metaRaw.requestShape;
      if (typeof metaRaw.requestNonInteractive === 'boolean') {
        requestNonInteractive = metaRaw.requestNonInteractive;
      }
    } catch {
      // meta file absent or malformed — proceed without it
    }
    return {
      agentId,
      filePath,
      toolUseId,
      agentType,
      parentAgentId,
      spawnDepth,
      requestShape,
      requestNonInteractive,
    };
  }

  /**
   * Register a processor to run during session processing.
   * Processors are sorted by priority (lower runs first).
   */
  registerProcessor(processor: SessionProcessor): void {
    this.processors.push(processor);
    this.processors.sort((a, b) => a.priority - b.priority);
    logger.debug(`[claude-adapter] Registered processor: ${processor.name} (priority: ${processor.priority})`);
  }

  /**
   * Apply processor sync updates to session metadata.
   * Merges updates from all processors into session state.
   */
  private async applySyncUpdates(
    sessionId: string,
    results: Array<{ metadata?: any }>
  ): Promise<void> {
    try {
      const sessionStore = new SessionStore();
      const session = await sessionStore.loadSession(sessionId);

      if (!session) {
        logger.warn(`[claude-adapter] Session not found for sync updates: ${sessionId}`);
        return;
      }

      for (const result of results) {
        if (!result.metadata?.syncUpdates) continue;

        const { syncUpdates } = result.metadata;

        // Apply metrics updates
        if (syncUpdates.metrics) {
          session.sync ??= {};
          session.sync.metrics ??= {
            lastProcessedTimestamp: Date.now(),
            processedRecordIds: [],
            totalDeltas: 0,
            totalSynced: 0,
            totalFailed: 0
          };

          // Merge processedRecordIds (deduplicate)
          if (syncUpdates.metrics.processedRecordIds) {
            const existing = new Set(session.sync.metrics.processedRecordIds || []);
            for (const id of syncUpdates.metrics.processedRecordIds) {
              existing.add(id);
            }
            session.sync.metrics.processedRecordIds = Array.from(existing);
          }

          // Update counters (increment, don't overwrite)
          if (syncUpdates.metrics.totalDeltas !== undefined) {
            session.sync.metrics.totalDeltas = (session.sync.metrics.totalDeltas || 0) + syncUpdates.metrics.totalDeltas;
          }
          if (syncUpdates.metrics.totalSynced !== undefined) {
            session.sync.metrics.totalSynced = (session.sync.metrics.totalSynced || 0) + syncUpdates.metrics.totalSynced;
          }
          if (syncUpdates.metrics.totalFailed !== undefined) {
            session.sync.metrics.totalFailed = (session.sync.metrics.totalFailed || 0) + syncUpdates.metrics.totalFailed;
          }
          if (syncUpdates.metrics.lastProcessedTimestamp !== undefined) {
            session.sync.metrics.lastProcessedTimestamp = syncUpdates.metrics.lastProcessedTimestamp;
          }
        }

        // Apply conversations updates
        if (syncUpdates.conversations) {
          session.sync ??= {};
          session.sync.conversations ??= {
            lastSyncedMessageUuid: undefined,
            lastSyncedHistoryIndex: -1,
            totalMessagesSynced: 0,
            totalSyncAttempts: 0
          };

          // Update conversation tracking (latest wins)
          if (syncUpdates.conversations.lastSyncedMessageUuid !== undefined) {
            session.sync.conversations.lastSyncedMessageUuid =
              syncUpdates.conversations.lastSyncedMessageUuid;
          }
          if (syncUpdates.conversations.lastSyncedHistoryIndex !== undefined) {
            session.sync.conversations.lastSyncedHistoryIndex =
              Math.max(
                session.sync.conversations.lastSyncedHistoryIndex ?? -1,
                syncUpdates.conversations.lastSyncedHistoryIndex
              );
          }
          if (syncUpdates.conversations.conversationId !== undefined) {
            session.sync.conversations.conversationId = syncUpdates.conversations.conversationId;
          }
          if (syncUpdates.conversations.lastSyncAt !== undefined) {
            session.sync.conversations.lastSyncAt = syncUpdates.conversations.lastSyncAt;
          }

          // Update counters (increment, don't overwrite)
          if (syncUpdates.conversations.totalMessagesSynced !== undefined) {
            session.sync.conversations.totalMessagesSynced =
              (session.sync.conversations.totalMessagesSynced || 0) +
              syncUpdates.conversations.totalMessagesSynced;
          }
          if (syncUpdates.conversations.totalSyncAttempts !== undefined) {
            session.sync.conversations.totalSyncAttempts =
              (session.sync.conversations.totalSyncAttempts || 0) +
              syncUpdates.conversations.totalSyncAttempts;
          }
        }
      }

      // Persist session ONCE after all updates applied
      await sessionStore.saveSession(session);

      logger.debug(`[claude-adapter] Session persisted after all processors completed`);
    } catch (error) {
      logger.error(`[claude-adapter] Failed to apply sync updates:`, error);
      throw error;
    }
  }

  /**
   * Process session file with all registered processors.
   * Reads file once, passes ParsedSession to all processors.
   *
   * @param filePath - Path to agent session file
   * @param sessionId - CodeMie session ID
   * @param context - Processing context (for processors that need API access)
   * @returns Aggregated results from all processors
   */
  async processSession(
    filePath: string,
    sessionId: string,
    context: ProcessingContext
  ): Promise<AggregatedResult> {
    try {
      logger.debug(`[claude-adapter] Processing session ${sessionId} with ${this.processors.length} processor${this.processors.length !== 1 ? 's' : ''}`);

      // 1. Parse session file once (includes sub-agent discovery)
      const parsedSession = await this.parseSessionFile(filePath, sessionId);

      // 1b. A record that starts on an existing transcript (resume) skips what precedes its start.
      // A failed baseline skips the whole run: processing without it would send the earlier
      // records again. The marker stays, so the next run retries it.
      let baselineCutoffMs: number | undefined;
      try {
        const sessionStore = new SessionStore();
        const session = await sessionStore.loadSession(sessionId);
        if (!session) {
          // The marker is unknown, so the run is skipped as if it were set.
          logger.error('[claude-adapter] Session record could not be loaded, run skipped', { sessionId });
          return {
            success: false,
            processors: { baseline: { success: false, message: 'Run skipped: session record could not be loaded' } },
            totalRecords: 0,
            failedProcessors: ['baseline']
          };
        }
        baselineCutoffMs = session.runtimeCheckpoint?.baselineCutoffMs;
        if (baselineCutoffMs !== undefined) {
          await applyClaudeBaseline({
            sessionStore,
            metricsProcessor: this.metricsProcessor,
            conversationsProcessor: this.conversationsProcessor,
            parsedSession,
            cutoffMs: baselineCutoffMs,
            context,
            caller: 'cli',
            loadedSession: session
          });
        }
      } catch (error) {
        if (baselineCutoffMs !== undefined) {
          logger.error('[claude-adapter] Baseline failed, run skipped', { sessionId, error });
          const message = `Run skipped: baseline failed: ${error instanceof Error ? error.message : String(error)}`;
          return {
            success: false,
            processors: { baseline: { success: false, message } },
            totalRecords: 0,
            failedProcessors: ['baseline']
          };
        }
        logger.error('[claude-adapter] Baseline failed, processing without it', { sessionId, error });
      }

      // 2. Execute processors in priority order and collect results
      const processorResults: Record<string, {
        success: boolean;
        message?: string;
        recordsProcessed?: number;
      }> = {};
      const failedProcessors: string[] = [];
      const allResults: Array<{ metadata?: any }> = [];
      let totalRecords = 0;

      for (const processor of this.processors) {
        try {
          // Check if processor should run
          if (!processor.shouldProcess(parsedSession)) {
            logger.debug(`[claude-adapter] Processor ${processor.name} skipped (shouldProcess returned false)`);
            continue;
          }

          logger.debug(`[claude-adapter] Running processor: ${processor.name}`);

          // Execute processor
          const result = await processor.process(parsedSession, context);
          allResults.push(result);

          processorResults[processor.name] = {
            success: result.success,
            message: result.message,
            recordsProcessed: result.metadata?.recordsProcessed as number | undefined
          };

          // Track failures
          if (!result.success) {
            failedProcessors.push(processor.name);
            logger.warn(`[claude-adapter] Processor ${processor.name} failed: ${result.message}`);
          } else {
            logger.debug(`[claude-adapter] Processor ${processor.name} succeeded: ${result.message}`);
          }

          // Accumulate records
          const recordsProcessed = result.metadata?.recordsProcessed as number | undefined;
          if (typeof recordsProcessed === 'number') {
            totalRecords += recordsProcessed;
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : 'Unknown error';
          logger.error(`[claude-adapter] Processor ${processor.name} threw error:`, error);

          processorResults[processor.name] = {
            success: false,
            message: errorMessage
          };
          failedProcessors.push(processor.name);
        }
      }

      // 3. Apply all sync updates and persist session ONCE
      await this.applySyncUpdates(sessionId, allResults);

      // 4. Aggregate results
      const result: AggregatedResult = {
        success: failedProcessors.length === 0,
        processors: processorResults,
        totalRecords,
        failedProcessors,
        lastRecordAt: latestRecordTime(parsedSession.recordTimes, context.recordsBeforeMs)
      };

      logger.debug(
        `[claude-adapter] Processing complete: ${result.success ? 'SUCCESS' : 'FAILED'} ` +
        `(${totalRecords} records, ${failedProcessors.length} failed processors)`
      );

      return result;
    } catch (error) {
      logger.error(`[claude-adapter] Session processing failed:`, error);
      throw error;
    }
  }
}
