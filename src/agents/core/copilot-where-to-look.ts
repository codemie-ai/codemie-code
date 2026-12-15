import { logger } from '@/utils/logger.js';
import { pathUnderHome } from '@/utils/paths.js';

/**
 * Where to look after an internal error of a Copilot hook, lowercase for the middle of a sentence: the CodeMie log
 * file when the logger writes one, and the proxy doctor.
 */
export function whereToLook(): string {
  const logFile = logger.getLogFilePath();
  return logFile === null ? 'run `codemie proxy doctor`' : `check the CodeMie log ${pathUnderHome(logFile)} and run \`codemie proxy doctor\``;
}
