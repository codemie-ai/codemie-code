/**
 * What disconnect tells the user about the rest of Desktop's profile library: which profile files cannot be read (Desktop
 * will not load any configuration while one is broken) and which readable profiles of the user's own they could apply.
 * Lenient and read-only: a file that cannot be read is named, never an error.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  META_FILE,
  classify,
  isRecord,
  normalizeProfile,
  profilePath,
} from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import type { DesktopState } from './desktop-library.js';

export interface LibrarySurvey {
  /** Paths of listed profile files that are missing, not JSON or not an object. */
  unreadable: string[];
  /** Names of the user's own readable gateway profiles. Raw: shown through `displayName`. */
  userProfiles: string[];
}

const NOTHING_FOUND: LibrarySurvey = { unreadable: [], userProfiles: [] };

export async function surveyLibrary(baseDir: string, localKey: string, record: DesktopState | null): Promise<LibrarySurvey> {
  const libDir = join(baseDir, 'configLibrary');
  let entries: unknown;
  try {
    entries = (JSON.parse(await readFile(join(libDir, META_FILE), 'utf-8')) as { entries?: unknown }).entries;
  } catch (error) {
    logger.debug('[claude-desktop] Library index not readable for the disconnect survey', ...sanitizeLogArgs(error));
    return NOTHING_FOUND;
  }
  if (!Array.isArray(entries)) return NOTHING_FOUND;

  const survey: LibrarySurvey = { unreadable: [], userProfiles: [] };
  for (const entry of entries as unknown[]) {
    if (!isRecord(entry) || typeof entry.id !== 'string') continue;
    let path: string;
    try {
      path = profilePath(libDir, entry.id);
    } catch {
      continue;
    }
    const name = typeof entry.name === 'string' ? entry.name : '';
    try {
      const raw: unknown = JSON.parse(await readFile(path, 'utf-8'));
      if (!isRecord(raw)) throw new Error('not an object');
      if (classify(normalizeProfile(raw, localKey), entry.id, name, record, localKey) === 'user') survey.userProfiles.push(name || entry.id);
    } catch (error) {
      logger.debug('[claude-desktop] Profile file not readable for the disconnect survey', ...sanitizeLogArgs(error));
      survey.unreadable.push(path);
    }
  }
  return survey;
}
