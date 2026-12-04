/**
 * Active time of an agy run, read from its transcript: agy fires no prompt hook, so the hook
 * pipeline cannot measure it. Steps carry second-precision creation times only.
 */

import type { RunWindow } from '../../../../providers/plugins/sso/session/processors/metrics/MetricsWriter.js';
import { stepTime, type AgyStep } from './agy-transcript.js';

/** The time from the first to the last step of one agy execution, epoch ms. */
interface ExecutionSpan {
  start: number;
  end: number;
}

function isInWindow(time: number, window: RunWindow): boolean {
  return time >= window.startTime && (window.upperBound === undefined || time < window.upperBound);
}

/** A reply that calls no tool ends an agy execution (Stop reason NO_TOOL_CALL). */
function endsExecution(step: AgyStep): boolean {
  return step.type === 'PLANNER_RESPONSE' && (step.tool_calls?.length ?? 0) === 0;
}

/**
 * The executions inside the window. One starts at a USER_INPUT, or at the first step after an
 * execution ended (a background task or subagent woke the agent), and runs to the step that ends it.
 */
function executionSpans(steps: AgyStep[], window: RunWindow): ExecutionSpan[] {
  const spans: ExecutionSpan[] = [];
  let open: ExecutionSpan | undefined;
  for (const step of steps) {
    const time = stepTime(step);
    if (time === undefined || !isInWindow(time, window)) continue;
    if (step.type === 'USER_INPUT') open = undefined;
    if (!open) {
      open = { start: time, end: time };
      spans.push(open);
    }
    open.end = time;
    if (endsExecution(step)) open = undefined;
  }
  return spans;
}

/**
 * The time agy worked inside the window, to the second. A span ends when its last step starts, so
 * the time the last reply of each execution took to write is not counted.
 */
export function activeDurationMs(steps: AgyStep[], window: RunWindow): number {
  return executionSpans(steps, window).reduce((total, span) => total + span.end - span.start, 0);
}
