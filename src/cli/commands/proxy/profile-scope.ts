import { ConfigLoader } from '@/utils/config.js';
import { readConnectionRecord } from './daemon-manager.js';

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

/** Where a recorded profile was found: the working folder's config, the global config, or the connection record's folder. */
export type ProfileFoundIn = 'local' | 'global' | 'record';

/**
 * The folder profile `name` resolves in and where it was found: the working folder when its config or the global one
 * holds it (`'local'` / `'global'`, as `profileScope` answers), else the connection record's `profileDir` when the
 * record names this profile and that folder's own config holds it (`'record'`); `undefined` when none does. Only reads.
 */
export async function recordedProfileDir(name: string): Promise<{ profileDir: string; foundIn: ProfileFoundIn } | undefined> {
  const scope = await profileScope(name);
  if (scope) return { profileDir: process.cwd(), foundIn: scope };
  const record = await readConnectionRecord();
  if (record?.profile !== name || !record.profileDir) return undefined;
  return (await ConfigLoader.loadLocalConfigProfile(record.profileDir, name)).name === name
    ? { profileDir: record.profileDir, foundIn: 'record' }
    : undefined;
}

/** The `profileDir` to record for profile `name` taken from the working folder: that folder when its own config holds it, else `null`. */
export async function profileDirToRecord(name: string): Promise<string | null> {
  return (await profileScope(name)) === 'local' ? process.cwd() : null;
}
