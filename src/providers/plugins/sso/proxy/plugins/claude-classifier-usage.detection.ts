/**
 * Detects Claude auto-mode classifier calls by analyzing request body structure.
 *
 * The classifier is a lightweight security review model run by Claude Code's auto-mode
 * feature before certain tool calls. These calls currently vanish from spend analytics
 * because they produce no transcript line.
 *
 * Detection signal (from task0-findings.md, EPMCDME-18309):
 * - `system` prompt contains the security monitor marker text, AND
 * - `tools` field is absent, undefined, or an empty array
 *
 * The model name is NOT a signal (the classifier uses the session's main model).
 * See: docs/superpowers/tasks/2026-12-10-spend-reconciliation-otlp-model-name/task0-findings.md (a)
 */

/**
 * The marker text that appears at the start of system[1].text in every classifier call.
 * See EPMCDME-18309, task0-findings.md (a).
 */
export const CLASSIFIER_SYSTEM_PROMPT_MARKER = 'You are a security monitor for autonomous AI coding agents.';

/**
 * Detects whether a request body is a classifier call.
 *
 * @param requestBody The parsed request body object
 * @returns true if the body has both the classifier system-prompt marker and no tools; false otherwise
 *
 * Never reads model name or any other field. Safely handles malformed/missing system arrays.
 */
export function isClassifierRequest(requestBody: Record<string, unknown>): boolean {
  // Guard: system must be an array
  if (!Array.isArray(requestBody.system)) {
    return false;
  }

  // Guard: system array must not be empty
  if (requestBody.system.length === 0) {
    return false;
  }

  // Check: at least one element in system array must have text starting with the marker
  const hasMarker = requestBody.system.some((element) => {
    if (typeof element !== 'object' || element === null) {
      return false;
    }
    const text = (element as Record<string, unknown>).text;
    if (typeof text !== 'string') {
      return false;
    }
    return text.startsWith(CLASSIFIER_SYSTEM_PROMPT_MARKER);
  });

  if (!hasMarker) {
    return false;
  }

  // Check: tools must be absent, undefined, or an empty array
  const tools = requestBody.tools;
  if (tools === undefined) {
    return true;
  }
  if (!Array.isArray(tools)) {
    return false;
  }
  // tools is an array; return true only if it's empty
  return tools.length === 0;
}
