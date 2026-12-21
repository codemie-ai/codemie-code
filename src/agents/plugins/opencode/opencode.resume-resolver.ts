/**
 * `--resume` resolution shared by codemie-code and opencode: turns a banner CodeMie session id or
 * a native `ses_*` id into the OpenCode session id to launch with, or a failure message.
 */

import type { ResumeOwnershipResult } from '../../core/types.js';
import {
  loadRecords,
  matchCodemieRecords,
  type LoadedRecord,
  type SessionRecordFile,
} from '../../core/session/session-ownership.js';
import { SESSION_ORIGIN } from '../../core/session/types.js';
import { getCodemiePath } from '../../../utils/paths.js';
import { logger } from '../../../utils/logger.js';
import { probeSessions, type StorageProbe } from './opencode.resume-storage.js';

const OPENCODE_SESSION_ID = /^ses_[A-Za-z0-9]+$/;

export interface OpenCodeResumeInput {
  resumeId: string;
  agentName: string;
  storagePath: string;
  sessionsDir?: string;
}

function failure(message: string): ResumeOwnershipResult {
  return { supported: true, owned: false, failure: message };
}

function isOwn(record: SessionRecordFile): boolean {
  return record.origin !== SESSION_ORIGIN.EXTERNAL_RESUME;
}

/** `ses_*` ids a record's conversation sync saw: `conversationId` first, then the history keys. */
function candidatesOf(record: SessionRecordFile): string[] {
  const conversations = record.sync?.conversations;
  const ids = [
    conversations?.conversationId,
    ...Object.keys(conversations?.historyIndexByConversation ?? {}),
  ].filter((id): id is string => typeof id === 'string' && OPENCODE_SESSION_ID.test(id));
  return [...new Set(ids)];
}

async function safeProbe(storagePath: string, ids: string[]): Promise<StorageProbe> {
  try {
    return await probeSessions(storagePath, ids);
  } catch (error) {
    return { state: 'unreadable', reason: error instanceof Error ? error.message : String(error) };
  }
}

/** The greater id string wins when nothing else separates two candidates. */
function pickCandidate(
  candidates: string[],
  conversationId: string | undefined,
  updated: Map<string, number> | undefined,
): string {
  const rank = (id: string): [number, number, string] => [
    updated?.get(id) ?? -1,
    id === conversationId ? 1 : 0,
    id,
  ];
  return candidates.reduce((best, id) => {
    const a = rank(id);
    const b = rank(best);
    if (a[0] !== b[0]) return a[0] > b[0] ? id : best;
    if (a[1] !== b[1]) return a[1] > b[1] ? id : best;
    return a[2] > b[2] ? id : best;
  });
}

function resolved(
  agentName: string,
  record: LoadedRecord | undefined,
  nativeResumeId: string,
  owned: boolean,
): ResumeOwnershipResult {
  return {
    supported: true,
    owned,
    nativeResumeId,
    auditData: {
      nativeAgent: agentName,
      nativeResumeId,
      ...(record?.record.sessionId && { codemieSessionId: record.record.sessionId }),
    },
  };
}

async function resolveSesId(
  input: OpenCodeResumeInput,
  records: LoadedRecord[],
): Promise<ResumeOwnershipResult> {
  const { resumeId, agentName, storagePath } = input;
  const hits = records.filter(({ record }) => candidatesOf(record).includes(resumeId));
  if (hits.length > 0) {
    const own = hits.find(({ record }) => isOwn(record));
    return resolved(agentName, own ?? hits[0], resumeId, own !== undefined);
  }

  const probe = await safeProbe(storagePath, [resumeId]);
  if (probe.state === 'ok' && probe.updated.has(resumeId)) {
    return resolved(agentName, undefined, resumeId, false);
  }
  if (probe.state === 'unreadable') {
    return failure(
      `OpenCode storage at ${storagePath} cannot be read (${probe.reason}), so id ${resumeId} cannot be checked`,
    );
  }
  return failure(`No session found for id ${resumeId}`);
}

async function resolveCodemieId(
  input: OpenCodeResumeInput,
  records: LoadedRecord[],
): Promise<ResumeOwnershipResult> {
  const { resumeId, agentName, storagePath } = input;
  if (!matchCodemieRecords(records, resumeId)) {
    return failure(`No session found for id ${resumeId}`);
  }

  // Several generation records can share one CodeMie id: rank only those that saw a ses_ id.
  const match = matchCodemieRecords(
    records.filter(({ record }) => candidatesOf(record).length > 0),
    resumeId,
  );
  if (!match) {
    return failure(
      `Session ${resumeId} exists but has no recorded OpenCode session id (its conversation did not finish syncing), so it cannot be resumed by this id`,
    );
  }

  const candidates = candidatesOf(match.loaded.record);
  let updated: Map<string, number> | undefined;
  if (candidates.length > 1) {
    const probe = await safeProbe(storagePath, candidates);
    updated = probe.state === 'ok' ? probe.updated : undefined;
  }
  const nativeId = candidates.length === 1
    ? candidates[0]
    : pickCandidate(candidates, match.loaded.record.sync?.conversations?.conversationId, updated);
  return resolved(agentName, match.loaded, nativeId, match.owned);
}

/** Resolve a `--resume` id for an OpenCode-based agent. Never throws. */
export async function resolveOpenCodeResume(input: OpenCodeResumeInput): Promise<ResumeOwnershipResult> {
  try {
    const records = loadRecords(input.sessionsDir ?? getCodemiePath('sessions')).filter(
      ({ record }) => record.agentName === input.agentName,
    );
    return OPENCODE_SESSION_ID.test(input.resumeId)
      ? await resolveSesId(input, records)
      : await resolveCodemieId(input, records);
  } catch (error) {
    logger.debug('[opencode-resume] Resolver failed', {
      resumeId: input.resumeId,
      error: error instanceof Error ? error.message : String(error),
    });
    return failure(`Could not check id ${input.resumeId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}
