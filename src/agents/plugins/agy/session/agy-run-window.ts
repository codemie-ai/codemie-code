/**
 * The run window of an agy session record: the slice of a conversation's transcript that one
 * CodeMie launch owns. A resumed conversation keeps one transcript across launches, and its
 * earlier steps may come from agy runs CodeMie never saw.
 */

import type { ProcessingContext } from '../../../core/session/BaseProcessor.js';
import type { RunWindow } from '../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';
import { resolveRunWindow } from '../../../core/session/run-window.js';
import { SessionStore } from '../../../core/session/SessionStore.js';

const MS_PER_SECOND = 1000;

function floorToSecond(time: number): number {
  return Math.floor(time / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * agy fires SessionStart only after it wrote the first prompt of the launch, and the hook creates the
 * record a second or more later. The window therefore starts at the launch: the start of the CodeMie
 * wrapper that spawned agy (`ownerStartedAt`), when the record has one. Steps of earlier launches of
 * a resumed conversation were written before that. agy stamps steps to the second, so both bounds
 * are floored to whole seconds and consecutive windows still split the transcript.
 */
export async function resolveAgyRunWindow(sessionId: string, context?: ProcessingContext): Promise<RunWindow> {
  const window = await resolveRunWindow(sessionId, context);
  const launchedAt = (await new SessionStore().loadSession(sessionId))?.ownerStartedAt;
  return {
    ...window,
    startTime: floorToSecond(Math.min(window.startTime, launchedAt ?? window.startTime)),
    ...(window.upperBound !== undefined && { upperBound: floorToSecond(window.upperBound) }),
  };
}

export function isInWindow(time: number, window: RunWindow): boolean {
  return time >= window.startTime && (window.upperBound === undefined || time < window.upperBound);
}
