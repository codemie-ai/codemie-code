/**
 * The recursive folder walk of `sharepoint list --recursive`: breadth-first, one `$top=200` page per folder, stopped
 * by `max` items or by the command's time. Imports no group.
 */

import { buildTarget } from '../graph/target.js';
import type { Runtime } from '../runtime.js';
import type { RawDriveItem } from './drive-item.js';
import { pathTarget, type DriveLocation } from './drive-location.js';
import { ITEM_SELECT } from './drive-transfer.js';

/** The time a folder read needs at least: a walk starts no folder with less left. */
export const WALK_MARGIN_MS = 10_000;
const WALK_PAGE = '200';

export interface Walked {
  items: RawDriveItem[];
  /** Why the walk ended early: `max` items collected with more left (or a folder with more children than one page), or the command time running out. */
  cut: 'max' | 'time' | null;
}

const joinPath = (parent: string, name: string): string => `${parent.replace(/\/+$/, '')}/${name}`;

/**
 * The items under `path`, folders before their contents (breadth-first). The first folder is always read; every
 * later one only while `rt.client.remainingMs()` is at least `marginMs`.
 */
export async function walkDrive(rt: Runtime, loc: DriveLocation, path: string, max: number, marginMs: number = WALK_MARGIN_MS): Promise<Walked> {
  const items: RawDriveItem[] = [];
  const queue: string[] = [path];
  let truncated = false;
  for (let read = 0; queue.length > 0; read += 1) {
    if (read > 0 && rt.client.remainingMs() < marginMs) return { items, cut: 'time' };
    const current = queue.shift() as string;
    const url = buildTarget(rt.env, `${pathTarget(loc, current)}/children`, { $top: WALK_PAGE, $select: ITEM_SELECT });
    const page = await rt.client.getJson<{ value?: RawDriveItem[]; '@odata.nextLink'?: string }>(url);
    const children = page.value ?? [];
    // A folder with more than one page of children is cut short; the footer then says so.
    if (page['@odata.nextLink']) truncated = true;
    for (const [index, child] of children.entries()) {
      items.push(child);
      if (child.folder !== undefined && child.name) queue.push(joinPath(current, child.name));
      if (items.length >= max && (index < children.length - 1 || queue.length > 0)) return { items, cut: 'max' };
    }
  }
  return { items, cut: truncated ? 'max' : null };
}
