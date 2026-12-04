/**
 * The folder of one registered skill or assistant under an agent's skills folder.
 *
 * The slug comes from the CodeMie catalog or from a saved registration, so it is checked
 * before anything is written to or removed from the folder it names.
 */

import path from 'path';
import { PathSecurityError } from '@/utils/errors.js';
import { isPathWithinDirectory } from '@/utils/paths.js';

/** One folder name: no separators, and neither `.` nor `..`. */
const SLUG = /^(?!\.{1,2}$)[A-Za-z0-9._-]+$/;

export function resolveSkillFolder(skillsDir: string, slug: string): string {
  const folder = path.join(skillsDir, slug);
  if (!SLUG.test(slug) || !isPathWithinDirectory(skillsDir, folder)) {
    throw new PathSecurityError(folder, `skill slug '${slug}' is not one folder name inside ${skillsDir}`);
  }
  return folder;
}
