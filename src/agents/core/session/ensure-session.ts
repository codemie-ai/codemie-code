import { logger } from '../../../utils/logger.js';
import { processStartedAt } from '../../../utils/processes.js';
import { CONTINUE_SESSION_ENV_KEY, RESUME_SESSION_ENV_KEY } from './types.js';

/**
 * Ensure session metadata file exists for SessionSyncer.
 * Creates a new session file in ~/.codemie/sessions/ if one doesn't already exist.
 *
 * @param sessionId - The CODEMIE_SESSION_ID
 * @param env - Process environment variables
 * @param defaultAgentName - Fallback agent name when CODEMIE_AGENT is unset (e.g. 'opencode', 'codemie-code')
 */
export async function ensureSessionFile(
  sessionId: string,
  env: NodeJS.ProcessEnv,
  defaultAgentName: string
): Promise<void> {
  try {
    const { SessionStore } = await import('./SessionStore.js');
    const sessionStore = new SessionStore();

    const existing = await sessionStore.loadSession(sessionId);
    if (existing) {
      logger.debug(`[${defaultAgentName}] Session file already exists`);
      return;
    }

    const agentName = env.CODEMIE_AGENT || defaultAgentName;
    const provider = env.CODEMIE_PROVIDER || 'unknown';
    const project = env.CODEMIE_PROJECT;
    // The launch folder may be a subfolder of a repo (or a parent holding one): the record stores
    // the real repository root. Env values set by BaseAgentAdapter still win for repository and
    // branch, so CLI_SESSION_TOTAL and CLI_LLM_USAGE_TOTAL stay in the same ES repository bucket.
    let workingDirectory = process.cwd();
    let gitBranch: string | undefined;
    let remoteRepository: string | undefined;
    try {
      const { resolveSessionGitContext, normalizeBranch } = await import('../../../utils/processes.js');
      const ctx = await resolveSessionGitContext(workingDirectory);
      workingDirectory = ctx?.root ?? workingDirectory;
      gitBranch = normalizeBranch(env.CODEMIE_GIT_BRANCH) ?? ctx?.branch;
      const envRepository = env.CODEMIE_REPOSITORY;
      remoteRepository = envRepository && envRepository !== 'unknown' ? envRepository : ctx?.repository;
    } catch {
      // Git detection optional
      gitBranch = env.CODEMIE_GIT_BRANCH && env.CODEMIE_GIT_BRANCH !== 'HEAD' ? env.CODEMIE_GIT_BRANCH : undefined;
      const envRepository = env.CODEMIE_REPOSITORY;
      remoteRepository = envRepository && envRepository !== 'unknown' ? envRepository : undefined;
    }

    if (!remoteRepository) {
      try {
        const { detectGitRemoteRepo } = await import('../../../utils/processes.js');
        remoteRepository = await detectGitRemoteRepo(process.cwd());
      } catch {
        // Git detection optional
      }
    }

    const codemieUrl = env.CODEMIE_URL;
    const clientType = env.CODEMIE_CLIENT_TYPE;
    const model = env.CODEMIE_MODEL;
    // The launch flags the SessionStart record would carry, so the run window resolves the same way
    const resumeSessionId = env[RESUME_SESSION_ENV_KEY];
    const continuesPriorSession = env[CONTINUE_SESSION_ENV_KEY] === '1';

    // A live record owned by this process (it runs in the wrapper): it ends by the agent's
    // onSessionEnd, or — if the wrapper dies first — as a stranded record of a later start.
    const session = {
      sessionId,
      agentName,
      provider,
      ...(project && { project }),
      ownerPid: process.pid,
      ownerStartedAt: processStartedAt(),
      ...(codemieUrl && { codemieUrl }),
      ...(clientType && { clientType }),
      ...(model && { model }),
      startTime: Date.now(),
      workingDirectory,
      ...(remoteRepository && { repository: remoteRepository }),
      ...(gitBranch && { gitBranch }),
      status: 'active' as const,
      activeDurationMs: 0,
      ...(resumeSessionId && { resumeSessionId }),
      ...(continuesPriorSession && { continuesPriorSession: true as const }),
      correlation: {
        status: 'matched' as const,
        agentSessionId: sessionId,
        retryCount: 0
      }
    };

    await sessionStore.saveSession(session);
    logger.debug(`[${defaultAgentName}] Created session metadata file`);

  } catch (error) {
    logger.warn(`[${defaultAgentName}] Failed to create session file:`, error);
    // Don't throw - processing can continue without session file (sync will fail though)
  }
}
