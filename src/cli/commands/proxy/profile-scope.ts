import { ConfigLoader } from '@/utils/config.js';

/**
 * Where profile `name` is: the working folder's config (a repo-local profile wins), else the global config; `undefined`
 * when neither holds it.
 */
export async function profileScope(name: string): Promise<'local' | 'global' | undefined> {
  // A legacy global config answers `default` for any name, hence the name checks.
  if ((await ConfigLoader.loadLocalConfigProfile(process.cwd(), name)).name === name) return 'local';
  if ((await ConfigLoader.loadGlobalConfigProfile(name)).name === name) return 'global';
  return undefined;
}
