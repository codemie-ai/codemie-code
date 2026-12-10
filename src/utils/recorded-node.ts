import { realpath } from 'fs';
import { dirname, isAbsolute } from 'path';
import { promisify } from 'util';

import { logger } from './logger.js';
import { isSamePath, isSamePathResolved } from './paths.js';
import { getCommandPath } from './processes.js';
import { sanitizeLogArgs } from './security.js';

/**
 * The Node a scheduled job or a hook of a local install records: the first `node` of `PATH` when it is the binary this
 * process runs on and the folder holding it is a real one, else `process.execPath`. The folder must be real because a
 * per-shell link folder of a version manager, or a junction, may go away sooner than the binary it points to.
 * Never throws: a lookup or a real-path call that fails answers `process.execPath`.
 */
export async function resolveRecordedNode(): Promise<string> {
  try {
    const found = await getCommandPath('node');
    if (!found || !isAbsolute(found)) return process.execPath;
    if (!(await isSamePathResolved(found, process.execPath))) return process.execPath;
    const folder = dirname(found);
    const realFolder = await promisify(realpath.native)(folder);
    return isSamePath(realFolder, folder) ? found : process.execPath;
  } catch (err) {
    logger.debug('[recorded-node] falling back to the running Node', ...sanitizeLogArgs({ err: err instanceof Error ? err.message : String(err) }));
    return process.execPath;
  }
}
