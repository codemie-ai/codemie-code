/**
 * Steps 2-3 of `connectDesktop`: which of the user's gateway profiles is the import source. Split out of
 * `desktop-connect.ts` to keep that file under its size cap; it reads the library and asks nothing but the source prompt.
 */

import { appliedConfigId, type NormalizedProfile, type ProfileKind } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import type { Library, LibraryProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.library.js';
import { ConfigurationError } from '@/utils/errors.js';
import { displayName, IMPORT_NOTHING } from './desktop-import.js';
import { labelOf } from './desktop-report.js';
import type { DesktopState } from './desktop-library.js';
import type { DesktopConnectOptions, DesktopConnectSeams } from './desktop-connect.js';

export interface Candidate {
  id: string;
  name: string;
  profile: LibraryProfile;
}

function names(candidates: Candidate[]): string {
  return candidates.map((candidate) => `"${labelOf(candidate.name, candidate.id)}"`).join(', ');
}

function chooseCandidate(from: string, library: Library, kinds: Map<string, ProfileKind>, candidates: Candidate[]): Candidate {
  const byId = [...library.profiles].filter(([id]) => id === from);
  const matches = byId.length > 0 ? byId : [...library.profiles].filter(([, profile]) => profile.name === from);
  if (matches.length === 0) {
    throw new ConfigurationError(
      `No Claude Desktop profile named or numbered "${displayName(from)}" in ${library.libDir}. ` +
      `Profiles to import from: ${names(candidates) || 'none'}. No file was changed.`
    );
  }
  if (matches.length > 1) {
    throw new ConfigurationError(
      `More than one Claude Desktop profile is named "${displayName(from)}"; give --from the profile id instead. No file was changed.`
    );
  }
  const [id, profile] = matches[0];
  const kind = kinds.get(id);
  if (kind === 'user') return { id, name: profile.name, profile };
  const why = kind === 'codemie'
    ? "it is CodeMie's own profile"
    : kind === 'legacy'
      ? "it holds CodeMie's gateway from an earlier connect; re-enter your earlier gateway values in Desktop"
      : 'it is not a gateway profile';
  throw new ConfigurationError(
    `Cannot import from "${displayName(from)}": ${why}. Profiles to import from: ${names(candidates) || 'none'}. No file was changed.`
  );
}

/** Steps 2-3: the source profile, or null when there is none to import from (null result with `cancelled` set when asked and cancelled). */
export async function pickSource(
  options: DesktopConnectOptions,
  seams: DesktopConnectSeams,
  library: Library,
  kinds: Map<string, ProfileKind>,
  record: DesktopState | null
): Promise<{ source: Candidate | null; cancelled: boolean; unchosen?: string }> {
  const candidates: Candidate[] = [...library.profiles]
    .filter(([id]) => kinds.get(id) === 'user')
    .map(([id, profile]) => ({ id, name: profile.name, profile }));

  if (options.from !== undefined) return { source: chooseCandidate(options.from, library, kinds, candidates), cancelled: false };
  if (candidates.length <= 1) return { source: candidates[0] ?? null, cancelled: false };

  const appliedId = appliedConfigId(library.meta);
  const applied = candidates.find((candidate) => candidate.id === appliedId);
  if (applied) return { source: applied, cancelled: false };

  // CodeMie's own profile applied (a reconnect or refresh), or nothing to import: no question to ask. The source of an
  // earlier import, or the user's profile CodeMie replaced, still identifies it; with neither there is none.
  if ((appliedId !== undefined && kinds.get(appliedId) === 'codemie') || options.import === 'none') {
    const remembered = [record?.sourceProfile?.id, record?.previousAppliedId];
    const known = remembered.map((id) => candidates.find((candidate) => candidate.id === id)).find((candidate) => candidate !== undefined);
    return { source: known ?? null, cancelled: false };
  }

  // No terminal and no --import imports nothing (story AC4); a source is needed only when something is imported.
  if (!options.interactive && options.import === undefined) return { source: null, cancelled: false, unchosen: names(candidates) };

  if (!options.interactive) {
    throw new ConfigurationError(
      `Claude Desktop has several gateway profiles of yours and none of your own profiles is applied: ${names(candidates)}. ` +
      'Choose one with --from <profile name or id>, or import nothing with --import none. No file was changed.'
    );
  }
  const plain = candidates.map((candidate) => labelOf(candidate.name, candidate.id));
  const labels = plain.map((label, index) => (plain.indexOf(label) === index && plain.lastIndexOf(label) === index
    ? label
    : `${label} [${displayName(candidates[index].id)}]`));
  const chosen = await seams.prompts.pickSource(labels);
  if (chosen === IMPORT_NOTHING) return { source: null, cancelled: false };
  const index = chosen === null ? -1 : labels.indexOf(chosen);
  return index < 0 ? { source: null, cancelled: true } : { source: candidates[index], cancelled: false };
}

/**
 * The shape of the profile Desktop has applied when it is not CodeMie's own, else null: what a connect with no source
 * is about to replace, so the plugins it holds can be named before they are lost.
 */
export function appliedProfileShape(library: Library, kinds: Map<string, ProfileKind>): NormalizedProfile | null {
  const appliedId = appliedConfigId(library.meta);
  if (appliedId === undefined || kinds.get(appliedId) === 'codemie') return null;
  return library.profiles.get(appliedId)?.shape ?? null;
}
