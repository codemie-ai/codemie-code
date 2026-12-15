/**
 * Group `drive`: OneDrive files. `list` and `info` read, `download` saves a file into the working directory. Item
 * shape and refs live in `drive-item.ts`, `<ref>` resolution in `drive-location.ts`, the transfer in
 * `drive-transfer.ts`; groups do not import each other.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { buildTarget } from '../graph/target.js';
import {
  addListFlags,
  addOutputFlags,
  declareCommand,
  emitList,
  getShaper,
  pageTokenFor,
  pageTop,
  parseFields,
  pickFields,
  processSink,
  resolveListFlags,
  resolveListTarget,
  runAction,
  writeJson,
  type OutputSink,
} from '../output.js';
import { authorise, createRuntime, type GroupDeps } from '../runtime.js';
import { resolveDownloadOut } from '../write.js';
import { shapeDriveItem, type RawDriveItem } from './drive-item.js';
import { pathTarget, withDriveId } from './drive-location.js';
import { ITEM_SELECT, downloadItem, getItem } from './drive-transfer.js';

export type DriveGroupDeps = GroupDeps;

export const FILES_READ: readonly ScopeNeed[] = [['Files.Read', 'Files.ReadWrite']];
const PAGE_MAX = 200;

declareCommand({ command: 'drive list', shaper: 'drive item', defaultLimit: 50, hardCap: PAGE_MAX, scopes: FILES_READ });

/** Registers `drive list`. */
function addList(drive: Command, deps: DriveGroupDeps, sink: OutputSink): void {
  addListFlags(drive.command('list [path]').description('List the items of a OneDrive folder (default the root, 50 items, at most 200)')).action(
    async (path: string | undefined, raw: { json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('drive list', raw);
        const rt = createRuntime(deps);
        await authorise(rt, FILES_READ);
        const first = (): URL => buildTarget(rt.env, `${pathTarget({ kind: 'me' }, path ?? '')}/children`, { $top: pageTop(flags.limit, PAGE_MAX), $select: ITEM_SELECT });
        const result = await rt.client.page<RawDriveItem>(resolveListTarget(rt.env, 'drive list', flags.page, first), { limit: flags.limit });
        let items = result.items;
        if (items.some((item) => !item.parentReference?.driveId)) {
          const own = await rt.client.getJson<{ id?: string }>(buildTarget(rt.env, '/me/drive', { $select: 'id' }));
          if (own.id) items = withDriveId(items, own.id);
        }
        emitList({ command: 'drive list', items, flags, nextToken: result.nextLink ? pageTokenFor('drive list', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
  );
}

/** Registers `drive info`. */
function addInfo(drive: Command, deps: DriveGroupDeps, sink: OutputSink): void {
  addOutputFlags(drive.command('info <ref>').description('Show one item: a OneDrive path starting with /, drives/<driveId>/items/<itemId>, or an item id')).action(
    async (ref: string, raw: { json?: boolean; fields?: string }) =>
      runAction(raw.json === true, async () => {
        const fields = parseFields('drive item', raw.fields);
        const rt = createRuntime(deps);
        await authorise(rt, FILES_READ);
        const shaped = shapeDriveItem(await getItem(rt, ref));
        if (raw.json) writeJson(sink, pickFields(shaped, fields));
        else sink.writeOut(`${getShaper('drive item').line(shaped)}\n`);
      }, sink)
  );
}

/** Registers `drive download`. */
function addDownload(drive: Command, deps: DriveGroupDeps, sink: OutputSink): void {
  drive
    .command('download <ref>')
    .description('Save a file into the working directory (an existing file is never overwritten)')
    .option('--out <path>', 'A folder, or a file path, inside the working directory')
    .option('--json', 'Print the stable JSON shape')
    .action(async (ref: string, raw: { out?: string; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const cwd = deps.cwd ?? process.cwd();
        // Checked before any request: an --out that cannot be used must not cost a Graph call.
        await resolveDownloadOut(raw.out, cwd);
        const rt = createRuntime(deps, { transfer: true });
        await authorise(rt, FILES_READ);
        const saved = await downloadItem(rt, await getItem(rt, ref), raw.out, cwd);
        if (raw.json) writeJson(sink, saved);
        else sink.writeOut(`Saved ${saved.saved_to} (${saved.bytes} bytes)\n`);
      }, sink)
    );
}

/** Registers the `drive` group on the `msgraph` command. */
export function registerDriveGroup(parent: Command, deps: DriveGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const drive = parent.command('drive').description('OneDrive files: list, info, download, upload');
  addList(drive, deps, sink);
  addInfo(drive, deps, sink);
  addDownload(drive, deps, sink);
}
