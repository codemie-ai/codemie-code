import { logger } from '../../utils/logger.js';
import type { ConfigProblem } from './opencode-user-config.js';

/** Strip control characters so a hostile path cannot inject terminal escapes. */
export function sanitizeForNotice(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\u0000-\u001f\u007f-\u009f]/g, '');
}

function describeProblem(p: ConfigProblem): string {
  const where = sanitizeForNotice(p.path);
  const offset = p.offset !== undefined ? ` at offset ${p.offset}` : '';
  return `[codemie] OpenCode config ${p.kind}: ${where} (${sanitizeForNotice(p.code)}${offset}); ignored`;
}

/**
 * One stderr line per problem and one for a depth raise. Never stdout (dry-run JSON and
 * ACP stdio stay clean). In silent mode the lines go to the logger instead.
 */
export function emitNotices(problems: ConfigProblem[], raisedFrom: number | undefined, silent: boolean): void {
  const lines = problems.map(describeProblem);
  if (raisedFrom !== undefined) {
    lines.push(`[codemie] OpenCode experimental.subagent_depth ${raisedFrom} raised to 2`);
  }
  for (const line of lines) {
    if (silent) {
      logger.warn(line);
    } else {
      console.error(line);
    }
  }
}
