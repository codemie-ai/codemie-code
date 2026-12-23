/**
 * Test seed for `work-consent.json`: the folder and all-folders agreements older CLIs wrote. This CLI only reads and
 * removes them (`consent-store.ts`), so a test that needs one writes it here, in the format those CLIs left.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { canonicalizePath, comparable } from '@/agents/core/project-allowlist.js';
import { getCodemiePath } from '@/utils/paths.js';

interface SeedScope {
  owner_hash: string;
  api_identity: string;
}

type SeedEntry = SeedScope & { project: string; folder: string; id: string; connected_at: number; all_folders?: true };

const storePath = (): string => getCodemiePath('work-consent.json');

async function append(entry: Omit<SeedEntry, 'id' | 'connected_at'>): Promise<void> {
  const path = storePath();
  let entries: SeedEntry[] = [];
  try {
    entries = (JSON.parse(await readFile(path, 'utf-8')) as { entries: SeedEntry[] }).entries;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const same = (e: SeedEntry): boolean =>
    (e.all_folders === true) === (entry.all_folders === true) &&
    e.owner_hash === entry.owner_hash &&
    e.api_identity === entry.api_identity &&
    e.project.trim().toLowerCase() === entry.project.trim().toLowerCase() &&
    comparable(e.folder) === comparable(entry.folder);
  if (entries.some(same)) return;
  await mkdir(dirname(path), { recursive: true });
  const added: SeedEntry = { ...entry, id: randomBytes(8).toString('hex'), connected_at: Date.now() };
  await writeFile(path, JSON.stringify({ version: 1, entries: [...entries, added] }, null, 2));
}

/** A folder agreement for `scope.project`, as an older CLI's `consent grant <folder>` left it; returns the canonical folder. */
export async function connectFolder(scope: SeedScope & { project: string }, folder: string): Promise<string> {
  const canonical = await canonicalizePath(folder);
  await append({ owner_hash: scope.owner_hash, api_identity: scope.api_identity, project: scope.project.trim(), folder: canonical });
  return canonical;
}

/** The all-folders agreement of this owner and backend, as an older CLI's `consent grant --all` left it. */
export async function connectAllFolders(scope: SeedScope): Promise<void> {
  await append({ owner_hash: scope.owner_hash, api_identity: scope.api_identity, project: '*', folder: '*', all_folders: true });
}
