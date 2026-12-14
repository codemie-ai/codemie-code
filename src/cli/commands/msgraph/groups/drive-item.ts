/** The drive-item shaper (`id, name, folder, size, at, by, url, ref`), used for the file hits of `search`. */

import { registerShaper, type Shaped } from '../output.js';

export interface RawDriveItem {
  id?: string;
  name?: string;
  size?: number;
  folder?: { childCount?: number };
  webUrl?: string;
  lastModifiedDateTime?: string;
  lastModifiedBy?: { user?: { displayName?: string; email?: string } };
  parentReference?: { driveId?: string; id?: string; path?: string };
}

export const DRIVE_ITEM_FIELDS = ['id', 'name', 'folder', 'size', 'at', 'by', 'url', 'ref'] as const;

/** `ref` names the item for later calls as `<driveId>/<itemId>`; `folder` is true for a folder. */
export function shapeDriveItem(raw: RawDriveItem): Shaped {
  const driveId = raw.parentReference?.driveId;
  return {
    id: raw.id ?? null,
    name: raw.name ?? null,
    folder: raw.folder !== undefined,
    size: raw.size ?? null,
    at: raw.lastModifiedDateTime ?? null,
    by: raw.lastModifiedBy?.user?.displayName ?? raw.lastModifiedBy?.user?.email ?? null,
    url: raw.webUrl ?? null,
    ref: driveId && raw.id ? `${driveId}/${raw.id}` : null,
  };
}

registerShaper('drive item', {
  fields: DRIVE_ITEM_FIELDS,
  shape: (raw) => shapeDriveItem(raw as RawDriveItem),
  line: (item) => [item.folder ? '[dir]' : '', item.name, item.by, item.url].filter(Boolean).join(' | '),
});
