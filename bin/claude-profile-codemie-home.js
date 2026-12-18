// One definition of the CodeMie home, shared by the stream and terminal launchers.
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * @returns {string} the configured CODEMIE_HOME, or ~/.codemie
 */
export function codemieHome() {
  return process.env.CODEMIE_HOME || join(homedir(), '.codemie');
}
