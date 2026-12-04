/**
 * Antigravity CLI (`agy`) transcript: one JSON step per line of
 * `brain/<conversationId>/.system_generated/logs/transcript_full.jsonl`.
 *
 * The format is undocumented, so it is read defensively: a line that is not JSON, or a step
 * without a numeric `step_index` or of an unknown `type`, is skipped, never fatal.
 *
 * Tool results carry no call id: a PLANNER_RESPONSE with N `tool_calls` is followed by its N
 * results as GENERIC steps, in call order.
 */

import type { ParsedSession } from '../../../core/session/BaseSessionAdapter.js';
import type { FileOperation, FileOperationType } from '../../../core/metrics/types.js';
import { readJSONLTolerant } from '../../../core/session/utils/jsonl-reader.js';
import { countContentLines, detectLanguage, extractFormat } from '../../../../utils/file-operations.js';
import { toCatalogModelId } from '../agy.model-variants.js';

const STEP_TYPES = ['USER_INPUT', 'PLANNER_RESPONSE', 'GENERIC', 'SYSTEM_MESSAGE', 'CHECKPOINT', 'ERROR_MESSAGE'] as const;

export type AgyStepType = (typeof STEP_TYPES)[number];

export interface AgyToolCall {
  name: string;
  args: Record<string, unknown>;
}

/** The fields of a transcript step CodeMie reads; agy writes more. */
export interface AgyStep {
  step_index: number;
  type: AgyStepType;
  /** `DONE`, `RUNNING` or `ERROR` */
  status?: string;
  /** ISO time the step was created (second precision) */
  created_at?: string;
  content?: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  cache_read_tokens?: number;
  tool_calls?: AgyToolCall[];
}

/** An agy transcript parsed by AgySessionAdapter: its steps and the conversation they belong to. */
export interface AgyParsedSession extends ParsedSession {
  /** The agy conversation id: the name of the transcript's `brain/` folder */
  agentSessionId: string;
  messages: AgyStep[];
}

/** One tool call of a PLANNER_RESPONSE and the GENERIC step holding its result, when written. */
export interface AgyToolInvocation {
  call: AgyToolCall;
  result?: AgyStep;
}

export type AgyToolOutcome = 'success' | 'failure';

/** Tool use of one or more PLANNER_RESPONSE steps, in the shape the metrics pipeline counts. */
export interface AgyToolUse {
  tools: Record<string, number>;
  toolStatus: Record<string, { success: number; failure: number }>;
  fileOperations: FileOperation[];
}

interface FileToolSpec {
  type: FileOperationType;
  pathArg: string;
  addedArg?: string;
  removedArg?: string;
}

const FILE_TOOLS = new Map<string, FileToolSpec>([
  ['write_file', { type: 'write', pathArg: 'Path', addedArg: 'Content' }],
  ['edit_file', { type: 'edit', pathArg: 'Path', addedArg: 'Replacement', removedArg: 'Target' }],
  ['read_file', { type: 'read', pathArg: 'Path' }],
  ['view_file', { type: 'read', pathArg: 'AbsolutePath' }],
]);

const USER_REQUEST_BLOCK = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/;

const UNKNOWN_TOOL = 'unknown';

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStepType(value: unknown): value is AgyStepType {
  return STEP_TYPES.includes(value as AgyStepType);
}

function stringOrUndefined(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Every entry stays a call, so results still pair with calls by position; a nameless one is counted as {@link UNKNOWN_TOOL}. */
function toToolCall(value: unknown): AgyToolCall {
  const call: Record<string, unknown> = isRecord(value) ? value : {};
  return { name: stringOrUndefined(call.name) ?? UNKNOWN_TOOL, args: isRecord(call.args) ? call.args : {} };
}

function toStep(value: unknown): AgyStep | null {
  if (!isRecord(value) || !isStepType(value.type)) return null;
  const stepIndex = numberOrUndefined(value.step_index);
  if (stepIndex === undefined) return null;
  const model = stringOrUndefined(value.model);
  return {
    step_index: stepIndex,
    type: value.type,
    status: stringOrUndefined(value.status),
    created_at: stringOrUndefined(value.created_at),
    content: stringOrUndefined(value.content),
    // agy records the listed id (gemini-4-carbon-high); analytics and cost use the catalog id.
    model: model === undefined ? undefined : toCatalogModelId(model),
    input_tokens: numberOrUndefined(value.input_tokens),
    output_tokens: numberOrUndefined(value.output_tokens),
    cache_read_tokens: numberOrUndefined(value.cache_read_tokens),
    tool_calls: Array.isArray(value.tool_calls) ? value.tool_calls.map(toToolCall) : undefined,
  };
}

/** A step that names no model inherits the last model an earlier step named (Google-login runs often omit it). */
function inheritModels(steps: AgyStep[]): AgyStep[] {
  let lastModel: string | undefined;
  return steps.map((step) => {
    lastModel = step.model ?? lastModel;
    return step.model || !lastModel ? step : { ...step, model: lastModel };
  });
}

/**
 * The valid steps of the transcript at `filePath`, ordered by `step_index`; a step written twice
 * keeps its last copy. Empty when the file does not exist.
 * @throws The read error for any failure other than a missing file
 */
export async function readAgyTranscript(filePath: string): Promise<AgyStep[]> {
  const byIndex = new Map<number, AgyStep>();
  for (const line of await readJSONLTolerant<unknown>(filePath, '[agy-transcript]')) {
    const step = toStep(line);
    if (step) byIndex.set(step.step_index, step);
  }
  return inheritModels([...byIndex.values()].sort((a, b) => a.step_index - b.step_index));
}

/** Epoch ms of a step's `created_at`, or undefined when it has none or it does not parse. */
export function stepTime(step: AgyStep): number | undefined {
  const time = Date.parse(step.created_at ?? '');
  return Number.isNaN(time) ? undefined : time;
}

/**
 * What the user typed in a USER_INPUT step: the text inside its `<USER_REQUEST>` wrapper, without
 * the metadata blocks agy appends after it; null when empty.
 */
export function userPromptText(step: AgyStep): string | null {
  const content = step.content ?? '';
  const request = USER_REQUEST_BLOCK.exec(content)?.[1] ?? content;
  return request.trim() || null;
}

/** A step that starts the next model call, so no earlier tool result follows it. */
function opensModelCall(step: AgyStep): boolean {
  return step.type === 'PLANNER_RESPONSE' || step.type === 'USER_INPUT';
}

/**
 * The tool calls of the PLANNER_RESPONSE at `steps[position]`, each paired by position with the
 * GENERIC steps that follow it up to the next PLANNER_RESPONSE or USER_INPUT.
 */
export function toolInvocationsAt(steps: AgyStep[], position: number): AgyToolInvocation[] {
  const results: AgyStep[] = [];
  for (let i = position + 1; i < steps.length && !opensModelCall(steps[i]); i++) {
    if (steps[i].type === 'GENERIC') results.push(steps[i]);
  }
  return (steps[position].tool_calls ?? []).map((call, i) => ({ call, result: results[i] }));
}

/**
 * Whether the tool results of the model call at `steps[position]` are all written: each of its
 * calls has a result that ended, or a later step opened the next model call, after which agy
 * writes no result of this one.
 */
export function toolResultsSettled(steps: AgyStep[], position: number): boolean {
  if (steps.slice(position + 1).some(opensModelCall)) return true;
  return toolInvocationsAt(steps, position).every(({ result }) => toolOutcome(result) !== undefined);
}

/** `success` for a result step that is DONE, `failure` for one in ERROR; undefined while running or unwritten. */
export function toolOutcome(result?: AgyStep): AgyToolOutcome | undefined {
  if (result?.status === 'DONE') return 'success';
  if (result?.status === 'ERROR') return 'failure';
  return undefined;
}

function fileOperationOf(call: AgyToolCall): FileOperation | undefined {
  const spec = FILE_TOOLS.get(call.name);
  if (!spec) return undefined;
  const path = stringOrUndefined(call.args[spec.pathArg]);
  const added = spec.addedArg ? stringOrUndefined(call.args[spec.addedArg]) : undefined;
  const removed = spec.removedArg ? stringOrUndefined(call.args[spec.removedArg]) : undefined;
  return {
    type: spec.type,
    ...(path && { path, format: extractFormat(path), language: detectLanguage(path) }),
    ...(added !== undefined && { linesAdded: countContentLines(added) }),
    ...(removed !== undefined && { linesRemoved: countContentLines(removed) }),
  };
}

/**
 * Tool counts, success/failure per tool, and the file operations of the calls that succeeded
 * (a failed write changed nothing).
 */
export function summarizeToolUse(invocations: AgyToolInvocation[]): AgyToolUse {
  const use: AgyToolUse = { tools: {}, toolStatus: {}, fileOperations: [] };
  for (const { call, result } of invocations) {
    use.tools[call.name] = (use.tools[call.name] ?? 0) + 1;
    const status = (use.toolStatus[call.name] ??= { success: 0, failure: 0 });
    const outcome = toolOutcome(result);
    if (outcome) status[outcome]++;
    const fileOperation = outcome === 'success' ? fileOperationOf(call) : undefined;
    if (fileOperation) use.fileOperations.push(fileOperation);
  }
  return use;
}

/** Every tool invocation of the transcript, in step order. */
export function allToolInvocations(steps: AgyStep[]): AgyToolInvocation[] {
  return steps.flatMap((step, position) => (step.type === 'PLANNER_RESPONSE' ? toolInvocationsAt(steps, position) : []));
}
