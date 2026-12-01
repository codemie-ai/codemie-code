/**
 * Evidence enricher: attaches session->Jira->git evidence to local GitHub Copilot sessions.
 *
 * Reads each session's `events.jsonl` (+ `workspace.yaml`) and sets `RawSessionData.evidence`. It only
 * ever adds data and NEVER throws — a session it cannot read simply gets no evidence.
 */

import { statSync } from 'fs';
import { basename, dirname } from 'path';
import type { RawSessionData } from '../data-loader.js';
import type { TicketEvidence } from '../types.js';
import type { CopilotEvent, CopilotWorkspaceManifest } from '../../../../agents/plugins/copilot-cli/copilot-cli-event-types.js';
import { COPILOT_CLI_AGENT_NAME, COPILOT_DESKTOP_AGENT_NAME } from '../../../../agents/plugins/copilot-cli/copilot-cli.constants.js';
import { readCopilotEventsTolerant } from '../../../../agents/plugins/copilot-cli/copilot-cli.storage-utils.js';
import { readWorkspaceManifest } from '../../../../agents/plugins/copilot-cli/copilot-cli.workspace.js';
import { detectGitBranch, detectGitRemoteRepo } from '../../../../utils/processes.js';
import { logger } from '../../../../utils/logger.js';
import { collectCopilotEvidenceInputs } from '../copilot-evidence.js';
import { buildTicketEvidence, type TicketKeyConfig } from '../ticket-evidence.js';

/** Upper bound on one git probe; the underlying helper's own timeout is 5s. */
const GIT_PROBE_TIMEOUT_MS = 2000;
const CONCURRENCY = 8;
/**
 * Transcripts above this size are not parsed for evidence: native discovery hands over only derived turn
 * records (not the raw events), so the file would be read and parsed a second time.
 */
const MAX_EVENTS_BYTES = 50 * 1024 * 1024;
/** `owner/repo`-like only; anything else from a manifest is dropped rather than reported. */
const REPOSITORY_RE = /^[\w.-]+\/[\w./-]+$/;

export interface EvidenceDeps {
  readEvents(filePath: string): CopilotEvent[];
  readManifest(sessionDir: string): CopilotWorkspaceManifest | null;
  detectBranch(cwd: string): Promise<string | undefined>;
  detectRepo(cwd: string): Promise<string | undefined>;
  /** Size of the transcript in bytes; undefined when unknown. */
  fileSize(filePath: string): number | undefined;
}

export const realEvidenceDeps: EvidenceDeps = {
  readEvents: readCopilotEventsTolerant,
  readManifest: readWorkspaceManifest,
  detectBranch: detectGitBranch,
  detectRepo: detectGitRemoteRepo,
  fileSize: (filePath) => {
    try {
      return statSync(filePath).size;
    } catch {
      return undefined;
    }
  },
};

async function withTimeout<T>(probe: Promise<T | undefined>): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      probe,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), GIT_PROBE_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function isCopilotEventsSession(raw: RawSessionData): boolean {
  const agent = raw.startEvent?.agentName;
  return (agent === COPILOT_CLI_AGENT_NAME || agent === COPILOT_DESKTOP_AGENT_NAME)
    && typeof raw.agentSessionFile === 'string'
    && basename(raw.agentSessionFile).toLowerCase() === 'events.jsonl';
}

async function evidenceFor(raw: RawSessionData, file: string, deps: EvidenceDeps, config?: TicketKeyConfig): Promise<TicketEvidence | undefined> {
  const size = deps.fileSize(file);
  if (size !== undefined && size > MAX_EVENTS_BYTES) {
    logger.debug(`[analytics] skipping evidence for ${raw.sessionId}: transcript is ${size} bytes`);
    return undefined;
  }
  const evidence = buildTicketEvidence(collectCopilotEvidenceInputs(deps.readEvents(file)), config);
  const manifest = deps.readManifest(dirname(file));

  let branch = evidence.primaryBranch ?? manifest?.branch;
  const gitDir = manifest?.gitRoot ?? manifest?.cwd ?? raw.startEvent?.data.workingDirectory;
  if (!branch && gitDir) branch = await withTimeout(deps.detectBranch(gitDir));
  if (branch) {
    evidence.primaryBranch = branch;
    if (evidence.branches.length === 0) evidence.branches = [branch];
  }

  // The repository comes from the manifest or the normalized remote — never the raw origin URL, which may hold credentials.
  const candidates = [manifest?.repository, gitDir ? await withTimeout(deps.detectRepo(gitDir)) : undefined];
  const repository = candidates.find((r): r is string => typeof r === 'string' && REPOSITORY_RE.test(r));
  if (repository) evidence.repository = repository;

  if (manifest?.userNamed && manifest.name) evidence.sessionName = manifest.name;
  return evidence;
}

/** One git probe per directory within a run: many sessions share a working directory. */
function memoizeByDir(probe: (cwd: string) => Promise<string | undefined>): (cwd: string) => Promise<string | undefined> {
  const cache = new Map<string, Promise<string | undefined>>();
  return (cwd) => {
    let result = cache.get(cwd);
    if (!result) {
      result = probe(cwd);
      cache.set(cwd, result);
    }
    return result;
  };
}

/** Attach evidence to every Copilot session that has an `events.jsonl`; mutates and returns `raws`. */
export async function enrichSessionEvidence(
  raws: RawSessionData[],
  baseDeps: EvidenceDeps = realEvidenceDeps,
  ticketConfig?: TicketKeyConfig
): Promise<RawSessionData[]> {
  const deps: EvidenceDeps = {
    ...baseDeps,
    detectBranch: memoizeByDir(baseDeps.detectBranch),
    detectRepo: memoizeByDir(baseDeps.detectRepo),
  };
  const targets = raws.filter(isCopilotEventsSession);
  for (let i = 0; i < targets.length; i += CONCURRENCY) {
    await Promise.all(targets.slice(i, i + CONCURRENCY).map(async (raw) => {
      try {
        const evidence = await evidenceFor(raw, raw.agentSessionFile as string, deps, ticketConfig);
        if (evidence) raw.evidence = evidence;
      } catch (error) {
        logger.debug(`[analytics] evidence enrichment failed for ${raw.sessionId}:`, error);
      }
    }));
  }
  return raws;
}
