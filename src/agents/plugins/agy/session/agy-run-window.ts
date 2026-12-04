/**
 * The run window of an agy session record: the slice of a conversation's transcript that one
 * CodeMie launch owns. A resumed conversation keeps one transcript across launches, and its
 * earlier steps may come from agy runs CodeMie never saw.
 */

import type { ProcessingContext } from '../../../core/session/BaseProcessor.js';
import type { RunWindow } from '../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';
import { resolveRunWindow } from '../../../core/session/run-window.js';

const MS_PER_SECOND = 1000;

function floorToSecond(time: number): number {
  return Math.floor(time / MS_PER_SECOND) * MS_PER_SECOND;
}

/**
 * agy stamps steps to the second, and the record starts at the SessionStart hook, often a fraction
 * of a second after the stamp of its first step. Both bounds are floored to whole seconds, so that
 * step falls inside its own record's window and consecutive windows still split the transcript.
 */
export async function resolveAgyRunWindow(sessionId: string, context?: ProcessingContext): Promise<RunWindow> {
  const window = await resolveRunWindow(sessionId, context);
  return {
    ...window,
    startTime: floorToSecond(window.startTime),
    ...(window.upperBound !== undefined && { upperBound: floorToSecond(window.upperBound) }),
  };
}

export function isInWindow(time: number, window: RunWindow): boolean {
  return time >= window.startTime && (window.upperBound === undefined || time < window.upperBound);
}
