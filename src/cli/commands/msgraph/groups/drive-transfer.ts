/**
 * What `drive` and `sharepoint` share when they move a file: reading one item by `<ref>` and saving it to a local
 * file. The caller passes a runtime built with `createRuntime(deps, { transfer: true })`. Imports no group.
 */

import { readFile, stat } from 'node:fs/promises';
import { MsgraphError, graphStatus, invalidInput } from '../errors.js';
import { buildTarget } from '../graph/target.js';
import { uploadFileInChunks } from '../graph/upload.js';
import type { Shaped } from '../output.js';
import type { Runtime } from '../runtime.js';
import { asConflict, downloadTarget, resolveDownloadOut, writeLocalFile } from '../write.js';
import { shapeDriveItem, type RawDriveItem } from './drive-item.js';
import { pathTarget, resolveRef, type DriveLocation } from './drive-location.js';

export const ITEM_SELECT = 'id,name,size,folder,file,webUrl,lastModifiedDateTime,lastModifiedBy,parentReference,eTag';

export type TransferItem = RawDriveItem & { eTag?: string; target: string };

export interface Downloaded {
  saved_to: string;
  bytes: number;
  ref: string | null;
  name: string;
}

/**
 * The item a `<ref>` names, with the Graph path it was read from (`target`); a 404 on a bare id gets a path hint.
 * @throws {MsgraphError} the read's Graph or network error (a 404 on a bare id carries a OneDrive-path hint).
 */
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
 * @throws {MsgraphError} `invalid_input` for a folder item, an `out` outside the working directory or with no
 *   folder, an unsafe metadata name, or an existing target; `graph_error` when the transfer fails or is incomplete
 *   (nothing is saved); the transport's timeout or network error.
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

/** The most one PUT may carry; anything larger goes through an upload session. */
export const SINGLE_PUT_MAX = 4_000_000;
/** Session chunks: four 320 KiB units. */
export const SESSION_CHUNK_BYTES = 1_310_720;
export const ABSENT = 'absent';
export const CONFLICT_HINT = 'Nothing was replaced. Run the dry run again and show the user the new state.';
const STOPPED = 'The upload stopped before its last part; nothing was replaced.';

/**
 * What an upload to `dest` would do: replace what is there (with its eTag as `ifMatch`) or create (`absent`).
 * @throws {MsgraphError} `invalid_input` when `dest` is a folder; `graph_error` when Graph returns no eTag; any
 *   Graph error other than a 404 (which means `absent`).
 */
export async function previewUpload(rt: Runtime, loc: DriveLocation, dest: string): Promise<{ effect: string; ifMatch: string }> {
  try {
    const item = await rt.client.getJson<RawDriveItem & { eTag?: string }>(buildTarget(rt.env, pathTarget(loc, dest), { $select: ITEM_SELECT }));
    if (item.folder !== undefined) throw invalidInput(`"${dest}" is a folder; give the file name to upload to.`);
    if (!item.eTag) throw new MsgraphError('graph_error', 'Graph did not return an eTag for the file that would be replaced.');
    const shaped = shapeDriveItem(item);
    const at = typeof shaped.at === 'string' ? shaped.at : 'an unknown time';
    return { effect: `replaces ${item.name ?? dest} (${item.size ?? 0} bytes, last changed by ${shaped.by ?? 'unknown'}, ${at})`, ifMatch: item.eTag };
  } catch (error) {
    if (graphStatus(error) === 404) return { effect: 'creates', ifMatch: ABSENT };
    throw error;
  }
}

async function putSmall(rt: Runtime, base: string, file: string, ifMatch: string): Promise<unknown> {
  const create = ifMatch === ABSENT;
  const response = await rt.client.send({
    method: 'PUT',
    url: buildTarget(rt.env, `${base}/content`, create ? { '@microsoft.graph.conflictBehavior': 'fail' } : undefined),
    body: { kind: 'bytes', data: await readFile(file) },
    headers: create ? undefined : { 'If-Match': ifMatch },
  });
  return response.data;
}

/** A failure before the last chunk ends the session (best effort) and says nothing was replaced; the last chunk stays unknown. */
async function stopSession(rt: Runtime, uploadUrl: string, error: unknown): Promise<unknown> {
  await rt.client.send({ method: 'DELETE', uploadUrl }).catch(() => undefined);
  if (error instanceof MsgraphError && error.code === 'graph_error') return new MsgraphError('graph_error', STOPPED, { status: error.status, cause: error });
  return error;
}

async function putLarge(rt: Runtime, base: string, file: string, size: number, ifMatch: string): Promise<unknown> {
  const create = ifMatch === ABSENT;
  const opened = await rt.client.send({
    method: 'POST',
    url: buildTarget(rt.env, `${base}/createUploadSession`),
    body: { kind: 'json', value: { item: { '@microsoft.graph.conflictBehavior': create ? 'fail' : 'replace' } } },
    headers: create ? undefined : { 'If-Match': ifMatch },
  });
  const uploadUrl = (opened.data as { uploadUrl?: string } | undefined)?.uploadUrl;
  if (!uploadUrl) throw new MsgraphError('graph_error', 'Graph did not return an upload session.');
  let sent = 0;
  try {
    return (await uploadFileInChunks({ client: rt.client, uploadUrl, path: file, size, chunkBytes: SESSION_CHUNK_BYTES, onChunkSent: (bytes) => void (sent = bytes) })).data;
  } catch (error) {
    if (size - sent <= SESSION_CHUNK_BYTES) throw error;
    throw await stopSession(rt, uploadUrl, error);
  }
}

/**
 * Upload a local file to `dest` (a full path inside the drive). `ifMatch` is the eTag it must still replace, or
 * `absent` to create only. Up to {@link SINGLE_PUT_MAX} bytes is one PUT, more goes through an upload session. The
 * check and the write are one request: the eTag is never re-read here.
 * @throws {MsgraphError} `conflict` on a 409 or 412 (the file changed or appeared since the dry run; nothing was
 *   replaced); `graph_error` when no upload session is returned or a session stops before its last part; the
 *   transport's timeout or network error.
 */
export async function uploadFile(rt: Runtime, loc: DriveLocation, file: string, dest: string, ifMatch: string): Promise<Shaped> {
  const size = (await stat(file)).size;
  const base = pathTarget(loc, dest);
  try {
    const item = size <= SINGLE_PUT_MAX ? await putSmall(rt, base, file, ifMatch) : await putLarge(rt, base, file, size, ifMatch);
    return shapeDriveItem((item ?? {}) as RawDriveItem);
  } catch (error) {
    throw asConflict(error, [409, 412], CONFLICT_HINT);
  }
}
