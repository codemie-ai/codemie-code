/**
 * What `drive` and `sharepoint` share when they move a file: reading one item by `<ref>` and saving it to a local
 * file. The caller passes a runtime built with `createRuntime(deps, { transfer: true })`. Imports no group.
 */

import { MsgraphError, graphStatus, invalidInput } from '../errors.js';
import { buildTarget } from '../graph/target.js';
import type { Runtime } from '../runtime.js';
import { downloadTarget, resolveDownloadOut, writeLocalFile } from '../write.js';
import { shapeDriveItem, type RawDriveItem } from './drive-item.js';
import { resolveRef } from './drive-location.js';

export const ITEM_SELECT = 'id,name,size,folder,file,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference,eTag';

export type TransferItem = RawDriveItem & { eTag?: string; target: string };

export interface Downloaded {
  saved_to: string;
  bytes: number;
  ref: string | null;
  name: string;
}

/** The item a `<ref>` names, with the Graph path it was read from (`target`); a 404 on a bare id gets a path hint. */
export async function getItem(rt: Runtime, ref: string): Promise<TransferItem> {
  const { target, form } = resolveRef(ref);
  try {
    const item = await rt.client.getJson<RawDriveItem & { eTag?: string }>(buildTarget(rt.env, target, { $select: ITEM_SELECT }));
    return { ...item, target };
  } catch (error) {
    if (form === 'id' && graphStatus(error) === 404 && error instanceof MsgraphError) {
      throw new MsgraphError(error.code, error.message, { hint: `give a OneDrive path such as /${ref}`, status: error.status, cause: error });
    }
    throw error;
  }
}

/**
 * Save an item's content to a local file: `out` is a folder, a file path or nothing (the working directory `cwd`).
 * A folder, an unsafe name or an existing file is refused before any byte is read from Graph or written.
 */
export async function downloadItem(rt: Runtime, item: TransferItem, out: string | undefined, cwd: string): Promise<Downloaded> {
  if (item.folder !== undefined) throw invalidInput(`"${item.name ?? item.id ?? 'the item'}" is a folder; download a file.`);
  const place = await resolveDownloadOut(out, cwd);
  const target = downloadTarget(place, item.name);
  let bytes = 0;
  await rt.client.download(buildTarget(rt.env, `${item.target}/content`), async (body) => {
    bytes = await writeLocalFile(target, body);
  });
  return { saved_to: target, bytes, ref: shapeDriveItem(item).ref as string | null, name: item.name ?? '' };
}
