import { resolve } from 'node:path';
import { ConfigurationError } from '@/utils/errors.js';

/**
 * `CODEMIE_HOME` as the absolute folder this process uses, when the variable is set; else none. A value holding a
 * control character cannot be written into a hook or a scheduled job: it throws, naming the variable alone.
 */
export function codemieHomeEnv(): Record<string, string> {
  const home = process.env.CODEMIE_HOME;
  if (!home) return {};
  // eslint-disable-next-line no-control-regex
  if (/[\x00-\x1f\x7f]/.test(home)) {
    throw new ConfigurationError('CODEMIE_HOME holds a control character and cannot be written into a hook or the scheduled job.');
  }
  return { CODEMIE_HOME: resolve(home) };
}
