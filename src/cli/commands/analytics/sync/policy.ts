/**
 * Include-external policy for `codemie analytics sync`.
 *
 * `includeExternal` controls whether sync includes data from outside the
 * organization's managed fleet. `'windows'` only includes it on `win32`
 * (CodeMie's managed-device signal), `'always'`/`'never'` ignore the platform.
 */

import { getErrorMessage } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { loadSyncSettings } from './config-store.js';
import type { IncludeExternalPolicy } from './types.js';

export function includeExternalFor(
  policy: IncludeExternalPolicy,
  platform: NodeJS.Platform
): boolean {
  switch (policy) {
    case 'always':
      return true;
    case 'never':
      return false;
    case 'windows':
      return platform === 'win32';
  }
}

/**
 * The team lead's rule of what the local folder gathers: whether `--include-external` of the installed sync settings
 * admits `platform`. Settings that do not load — none saved, or a file that cannot be read or parsed — admit nothing,
 * since the lead's answer is not known. Reads the settings at every call.
 */
export async function leadAdmits(platform: NodeJS.Platform = process.platform): Promise<boolean> {
  try {
    const settings = await loadSyncSettings();
    return settings !== null && includeExternalFor(settings.includeExternal, platform);
  } catch (error) {
    logger.debug('[analytics-sync] sync settings not loaded, nothing admitted', ...sanitizeLogArgs({ err: getErrorMessage(error) }));
    return false;
  }
}
