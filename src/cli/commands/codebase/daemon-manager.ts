import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import net from 'node:net';
import { getCodemieHome, getDirname } from '../../../utils/paths.js';
import { isProcessAlive, spawnDetached } from '../../../utils/processes.js';
import { ToolExecutionError } from '../../../utils/errors.js';
import { DAEMON_SCRIPT, STATE_FILE_FLAG, judgeDaemon, unverifiedMessage } from './daemon-identity.js';

export interface CodebaseUiState {
  pid: number;
  childPid?: number;
  port: number;
  url: string;
  startedAt: string;
}

const DEFAULT_CODEBASE_UI_PORT = 9749;
const DEFAULT_STATE_FILE = join(getCodemieHome(), 'codebase-memory-ui.json');

export async function readCodebaseUiState(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<CodebaseUiState | null> {
  try {
    const raw = await readFile(stateFile, 'utf-8');
    return JSON.parse(raw) as CodebaseUiState;
  } catch {
    return null;
  }
}

export async function writeCodebaseUiState(
  state: CodebaseUiState,
  stateFile: string = DEFAULT_STATE_FILE
): Promise<void> {
  const tmp = `${stateFile}.tmp`;
  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(tmp, JSON.stringify(state, null, 2), 'utf-8');
  await rename(tmp, stateFile);
}

export async function clearCodebaseUiState(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<void> {
  try {
    await unlink(stateFile);
  } catch {
    // Already gone.
  }
}

/** Delete the state file only while it still names `pid`: another command may have rewritten it. */
async function clearIfPid(stateFile: string, pid: number): Promise<void> {
  const state = await readCodebaseUiState(stateFile);
  if (state?.pid === pid) {
    await clearCodebaseUiState(stateFile);
  }
}

export async function isPortAvailable(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const server = net.createServer();

    server.once('error', () => {
      resolve(false);
    });

    server.once('listening', () => {
      server.close(() => resolve(true));
    });

    server.listen(port, '127.0.0.1');
  });
}

export type CodebaseUiStatus =
  | { status: 'stopped'; state: null }
  | { status: 'running'; state: CodebaseUiState }
  | { status: 'unknown'; state: CodebaseUiState; guidance: string };

/** Status of the UI recorded in `stateFile`; a dead or foreign pid clears the record. */
export async function checkCodebaseUiStatus(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<CodebaseUiStatus> {
  const state = await readCodebaseUiState(stateFile);
  if (!state) {
    return { status: 'stopped', state: null };
  }

  const verdict = await judgeDaemon(state, stateFile);
  if (verdict === 'daemon') {
    return { status: 'running', state };
  }
  if (verdict === 'unknown') {
    return { status: 'unknown', state, guidance: unverifiedMessage(state.pid, stateFile) };
  }

  await clearIfPid(stateFile, state.pid);
  return { status: 'stopped', state: null };
}

export interface SpawnCodebaseUiOptions {
  port?: number;
  stateFile?: string;
  readinessTimeoutMs?: number;
}

export async function spawnCodebaseUi(
  options: SpawnCodebaseUiOptions = {}
): Promise<CodebaseUiState> {
  const port = options.port ?? DEFAULT_CODEBASE_UI_PORT;
  const stateFile = options.stateFile ?? DEFAULT_STATE_FILE;
  const daemonBin = join(getDirname(import.meta.url), '../../../../bin', DAEMON_SCRIPT);
  const pid = spawnDetached(
    process.execPath,
    [
      daemonBin,
      '--port',
      String(port),
      STATE_FILE_FLAG,
      stateFile,
    ],
    { stdio: 'ignore' }
  );

  if (pid <= 0) {
    throw new ToolExecutionError(
      'codebase-memory-mcp',
      'Failed to start Codebase Memory graph UI process.'
    );
  }

  const timeoutMs = options.readinessTimeoutMs ?? 6000;
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    const state = await readCodebaseUiState(stateFile);
    if (state?.pid === pid && isProcessAlive(pid)) {
      return state;
    }

    if (!isProcessAlive(pid)) {
      await clearIfPid(stateFile, pid);
      throw new ToolExecutionError(
        'codebase-memory-mcp',
        `Codebase Memory graph UI failed to start. Run \`codebase-memory-mcp --ui=true --port=${port}\` to inspect the upstream error.`
      );
    }
  }

  await clearIfPid(stateFile, pid);
  throw new ToolExecutionError(
    'codebase-memory-mcp',
    `Codebase Memory graph UI did not become ready on port ${port} within 6 seconds.`
  );
}

/**
 * Signal the saved pid only when it is verified, right now, as this state file's daemon.
 *
 * @throws ToolExecutionError when the pid cannot be verified, cannot be signalled, or does not stop in time.
 */
export async function stopCodebaseUi(
  stateFile: string = DEFAULT_STATE_FILE
): Promise<'stopped' | 'not-running'> {
  const state = await readCodebaseUiState(stateFile);
  if (!state) {
    return 'not-running';
  }

  const verdict = await judgeDaemon(state, stateFile);
  if (verdict === 'unknown') {
    throw new ToolExecutionError('codebase-memory-mcp', unverifiedMessage(state.pid, stateFile));
  }
  if (verdict !== 'daemon') {
    await clearIfPid(stateFile, state.pid);
    return 'not-running';
  }

  try {
    process.kill(state.pid, 'SIGTERM');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') {
      await clearIfPid(stateFile, state.pid);
      return 'not-running';
    }
    throw new ToolExecutionError(
      'codebase-memory-mcp',
      `Could not signal Codebase Memory UI pid ${state.pid}: ${error instanceof Error ? error.message : String(error)}`
    );
  }

  for (let i = 0; i < 50; i++) {
    await new Promise<void>((resolve) => setTimeout(resolve, 100));
    if (!isProcessAlive(state.pid)) {
      await clearIfPid(stateFile, state.pid);
      return 'stopped';
    }
  }

  throw new ToolExecutionError(
    'codebase-memory-mcp',
    `Codebase Memory UI pid ${state.pid} did not stop within 5 seconds`
  );
}
