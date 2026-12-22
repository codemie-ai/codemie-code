import { readFile, unlink } from 'node:fs/promises';
import { writeFileAtomic } from '../atomic-write.js';
import { logger } from '../logger.js';
import { getCodemiePath } from '../paths.js';

/**
 * Failure state of the background update: which version is being installed, how many
 * times the installer started for it, and whether the failure notice was shown.
 */
export interface UpdateState {
  target: string;
  /** Installer starts for `target`, counted when an attempt begins, so a killed attempt counts. */
  attempts: number;
  /** Epoch ms of the latest attempt start. */
  startedAt: number;
  lastReason?: string;
  /** Target version the failure notice was last shown for. */
  noticeShownFor?: string;
}

/** In the CodeMie home, not in `versions/`: a `versions` folder that cannot be written is a failure to record. */
const STATE_FILE = 'update-state.json';

/** First try plus 3 retries. */
const MAX_ATTEMPTS = 4;

function statePath(): string {
  return getCodemiePath(STATE_FILE);
}

function isUpdateState(value: unknown): value is UpdateState {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.target === 'string' &&
    v.target.length > 0 &&
    typeof v.attempts === 'number' &&
    Number.isInteger(v.attempts) &&
    v.attempts >= 0 &&
    typeof v.startedAt === 'number' &&
    Number.isFinite(v.startedAt) &&
    (v.lastReason === undefined || typeof v.lastReason === 'string') &&
    (v.noticeShownFor === undefined || typeof v.noticeShownFor === 'string')
  );
}

async function writeState(state: UpdateState): Promise<void> {
  await writeFileAtomic(statePath(), JSON.stringify(state, null, 2));
}

/** Reads the state; a missing, malformed or wrongly shaped file gives null. Never throws. */
export async function readUpdateState(): Promise<UpdateState | null> {
  try {
    const parsed: unknown = JSON.parse(await readFile(statePath(), 'utf-8'));
    return isUpdateState(parsed) ? parsed : null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') {
      logger.debug('[update-state] Ignoring unreadable state file', error);
    }
    return null;
  }
}

/**
 * Records that an install of `target` is about to start. A different target starts a
 * fresh count. The count goes up before the install runs. A previous attempt for the same target
 * that left no reason was interrupted: that is recorded here, so it stays visible while the retry runs.
 */
export async function recordAttemptStart(target: string): Promise<void> {
  const current = await readUpdateState();
  const sameTarget = current?.target === target;
  const next: UpdateState = {
    target,
    attempts: (sameTarget ? current.attempts : 0) + 1,
    startedAt: Date.now(),
  };
  if (sameTarget) {
    const reason = failureReason(current, false);
    if (reason !== undefined) next.lastReason = reason;
  }
  if (current?.noticeShownFor !== undefined) next.noticeShownFor = current.noticeShownFor;
  await writeState(next);
}

/** Keeps target and count and stores why the attempt failed. Does nothing without state. */
export async function recordFailure(reason: string): Promise<void> {
  const current = await readUpdateState();
  if (!current) return;
  await writeState({ ...current, lastReason: reason });
}

/** Removes the state, after a successful update. A missing file is fine. */
export async function clearUpdateState(): Promise<void> {
  try {
    await unlink(statePath());
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code !== 'ENOENT') throw error;
  }
}

/**
 * The target a command should start the installer for, or null. Null when there is no
 * state, when an install already runs (`lockHeld`), or after the first try and 3 retries.
 */
export function pendingTarget(state: UpdateState | null, lockHeld: boolean): string | null {
  if (!state || lockHeld) return null;
  return state.attempts < MAX_ATTEMPTS ? state.target : null;
}

/**
 * Why the latest attempt failed, or undefined when it did not (fail yet). A recorded reason wins; an
 * attempt with no reason while no install runs (`lockLive` false) was killed or interrupted by sleep
 * or shutdown before it could record one, which counts as failed too.
 */
export function failureReason(state: UpdateState | null, lockLive: boolean): string | undefined {
  if (!state) return undefined;
  if (state.lastReason !== undefined) return state.lastReason;
  if (lockLive || state.attempts <= 0) return undefined;
  return `the install was interrupted before it finished (attempt ${state.attempts})`;
}

/** True when the latest attempt failed (see {@link failureReason}) and its notice was not yet shown for this target. */
export function shouldShowNotice(state: UpdateState | null, lockLive: boolean): boolean {
  return !!state && failureReason(state, lockLive) !== undefined && state.noticeShownFor !== state.target;
}

/** Marks the failure notice as shown for `target`. Does nothing without state. */
export async function markNoticeShown(target: string): Promise<void> {
  const current = await readUpdateState();
  if (!current) return;
  await writeState({ ...current, noticeShownFor: target });
}
