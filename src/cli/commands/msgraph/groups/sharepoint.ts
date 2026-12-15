/**
 * Group `sharepoint`: sites, document libraries and their files. `sites`, `site`, `drives` and `list` read, `download`
 * saves a file into the working directory. The recursive walk lives in `drive-walk.ts`, `<ref>` resolution and the
 * transfer in the drive helpers; groups do not import each other.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { invalidInput } from '../errors.js';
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
  registerShaper,
  resolveListFlags,
  resolveListTarget,
  runAction,
  writeJson,
  type OutputSink,
  type RawListFlags,
  type Shaped,
} from '../output.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { resolveDownloadOut } from '../write.js';
import type { RawDriveItem } from './drive-item.js';
import { pathTarget, siteTarget, withDriveId } from './drive-location.js';
import { downloadItem, getItem, ITEM_SELECT } from './drive-transfer.js';
import { walkDrive } from './drive-walk.js';

export type SharepointGroupDeps = GroupDeps;

export const SITES_READ: readonly ScopeNeed[] = [['Sites.Read.All', 'Sites.ReadWrite.All']];
const PAGE_MAX = 200;
const MAX_DEFAULT = 50;
const MAX_CEILING = 1000;

interface RawSite {
  id?: string;
  displayName?: string;
  name?: string;
  webUrl?: string;
}

function shapeSite(raw: RawSite): Shaped {
  return { id: raw.id ?? null, name: raw.displayName ?? raw.name ?? null, url: raw.webUrl ?? null };
}

for (const name of ['sharepoint site', 'sharepoint library']) {
  registerShaper(name, { fields: ['id', 'name', 'url'], shape: (raw) => shapeSite(raw as RawSite), line: (s) => [s.name, s.url].filter(Boolean).join(' | ') });
}

declareCommand({ command: 'sharepoint sites', shaper: 'sharepoint site', defaultLimit: 20, hardCap: PAGE_MAX, scopes: SITES_READ });
declareCommand({ command: 'sharepoint drives', shaper: 'sharepoint library', defaultLimit: 20, hardCap: PAGE_MAX, scopes: SITES_READ });
declareCommand({ command: 'sharepoint list', shaper: 'drive item', defaultLimit: 50, hardCap: PAGE_MAX, scopes: SITES_READ });

type ListRaw = RawListFlags & { search?: string; path?: string; recursive?: boolean; max?: string };

/** `/sites/{id}/drives`, or `/sites/{host}:/{path}:/drives` for the host:/path form (the colon closes the path). */
function drivesTarget(site: string): string {
  const base = siteTarget(site);
  if (!site.includes(':')) return `${base}/drives`;
  return base.endsWith(':/') ? `${base.slice(0, -2)}/drives` : `${base}:/drives`;
}

/** Registers `sharepoint sites`. */
function addSites(sp: Command, deps: SharepointGroupDeps, sink: OutputSink): void {
  addListFlags(sp.command('sites').description('Find SharePoint sites (your followed sites, or --search)').option('--search <query>', 'Search sites by text')).action(
    async (raw: ListRaw) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('sharepoint sites', raw);
        const rt = createRuntime(deps);
        await authorise(rt, SITES_READ);
        const search = (query: string): URL => buildTarget(rt.env, '/sites', { search: query, $top: pageTop(flags.limit, PAGE_MAX) });
        const followed = (): URL => buildTarget(rt.env, '/me/followedSites');
        const first = raw.search !== undefined ? search(raw.search) : followed();
        let result = await rt.client.page<RawSite>(resolveListTarget(rt.env, 'sharepoint sites', flags.page, () => first), { limit: flags.limit });
        if (raw.search === undefined && flags.page === undefined && result.items.length === 0) {
          result = await rt.client.page<RawSite>(search('*'), { limit: flags.limit });
        }
        emitList({ command: 'sharepoint sites', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('sharepoint sites', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
  );
}

/** Registers `sharepoint site`. */
function addSite(sp: Command, deps: SharepointGroupDeps, sink: OutputSink): void {
  addOutputFlags(sp.command('site <site>').description('Show one site: its id, or host:/server-relative/path')).action(async (site: string, raw: { json?: boolean; fields?: string }) =>
    runAction(raw.json === true, async () => {
      const fields = parseFields('sharepoint site', raw.fields);
      const rt = createRuntime(deps);
      await authorise(rt, SITES_READ);
      const shaped = shapeSite(await rt.client.getJson<RawSite>(buildTarget(rt.env, siteTarget(site), { $select: 'id,displayName,name,webUrl' })));
      if (raw.json) writeJson(sink, pickFields(shaped, fields));
      else sink.writeOut(`${getShaper('sharepoint site').line(shaped)}\n`);
    }, sink)
  );
}

/** Registers `sharepoint drives`. */
function addDrives(sp: Command, deps: SharepointGroupDeps, sink: OutputSink): void {
  addListFlags(sp.command('drives <site>').description('List the document libraries of a site (its id, or host:/server-relative/path)')).action(
    async (site: string, raw: ListRaw) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('sharepoint drives', raw);
        const rt = createRuntime(deps);
        await authorise(rt, SITES_READ);
        const first = (): URL => buildTarget(rt.env, drivesTarget(site), { $select: 'id,name,webUrl', $top: pageTop(flags.limit, PAGE_MAX) });
        const result = await rt.client.page<RawSite>(resolveListTarget(rt.env, 'sharepoint drives', flags.page, first), { limit: flags.limit });
        emitList({ command: 'sharepoint drives', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('sharepoint drives', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
  );
}

/** `--max` for a recursive list: 1..1000, default 50; a flag the walk does not honour is refused. */
function recursiveMax(raw: ListRaw): number {
  for (const [flag, given] of [['--limit', raw.limit !== undefined], ['--all', raw.all === true], ['--page', raw.page !== undefined]] as const) {
    if (given) throw invalidInput(`${flag} cannot be combined with --recursive.`, 'Use --max <n> (1 to 1000) to size a recursive list.');
  }
  if (raw.max === undefined) return MAX_DEFAULT;
  const max = /^\d+$/.test(raw.max.trim()) ? Number.parseInt(raw.max, 10) : Number.NaN;
  if (!Number.isInteger(max) || max < 1 || max > MAX_CEILING) throw invalidInput(`--max must be a whole number from 1 to ${MAX_CEILING}.`);
  return max;
}

async function listRecursive(rt: Runtime, drive: string, raw: ListRaw, sink: OutputSink): Promise<void> {
  const max = recursiveMax(raw);
  const flags = { ...resolveListFlags('sharepoint list', { json: raw.json, fields: raw.fields }), limit: max };
  await authorise(rt, SITES_READ);
  const walked = await walkDrive(rt, { kind: 'drive', id: drive }, raw.path ?? '', max);
  const time = walked.cut === 'time' ? ' The command time limit was reached before every folder was read.' : '';
  const hint = `use --max <n> (up to ${MAX_CEILING}) for more, or --path <folder> to list one folder.${time}`;
  emitList({ command: 'sharepoint list', items: withDriveId(walked.items, drive), flags, more: walked.cut !== null, hint }, sink);
}

/** Registers `sharepoint list`. */
function addList(sp: Command, deps: SharepointGroupDeps, sink: OutputSink): void {
  addListFlags(
    sp
      .command('list <drive>')
      .description('List the items of a document library (default the root, 50 items, at most 200)')
      .option('--path <folder>', 'A folder inside the library')
      .option('--recursive', 'Walk sub-folders breadth-first, up to --max items')
      .option('--max <n>', `With --recursive: the most items (default ${MAX_DEFAULT}, at most ${MAX_CEILING})`)
  ).action(async (drive: string, raw: ListRaw) =>
    runAction(raw.json === true, async () => {
      const rt = createRuntime(deps);
      if (raw.recursive) return listRecursive(rt, drive, raw, sink);
      if (raw.max !== undefined) throw invalidInput('--max only applies with --recursive.');
      const flags = resolveListFlags('sharepoint list', raw);
      await authorise(rt, SITES_READ);
      const first = (): URL => buildTarget(rt.env, `${pathTarget({ kind: 'drive', id: drive }, raw.path ?? '')}/children`, { $top: pageTop(flags.limit, PAGE_MAX), $select: ITEM_SELECT });
      const result = await rt.client.page<RawDriveItem>(resolveListTarget(rt.env, 'sharepoint list', flags.page, first), { limit: flags.limit });
      emitList({ command: 'sharepoint list', items: withDriveId(result.items, drive), flags, nextToken: result.nextLink ? pageTokenFor('sharepoint list', result.nextLink) : undefined, more: result.more }, sink);
    }, sink)
  );
}

/** Registers `sharepoint download`. */
function addDownload(sp: Command, deps: SharepointGroupDeps, sink: OutputSink): void {
  sp.command('download <ref>')
    .description('Save a file into the working directory (an existing file is never overwritten)')
    .option('--out <path>', 'A folder, or a file path, inside the working directory')
    .option('--json', 'Print the stable JSON shape')
    .action(async (ref: string, raw: { out?: string; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const cwd = deps.cwd ?? process.cwd();
        await resolveDownloadOut(raw.out, cwd);
        const rt = createRuntime(deps, { transfer: true });
        await authorise(rt, SITES_READ);
        const saved = await downloadItem(rt, await getItem(rt, ref), raw.out, cwd);
        if (raw.json) writeJson(sink, saved);
        else sink.writeOut(`Saved ${saved.saved_to} (${saved.bytes} bytes)\n`);
      }, sink)
    );
}

/** Registers the `sharepoint` group on the `msgraph` command. */
export function registerSharepointGroup(parent: Command, deps: SharepointGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const sp = parent.command('sharepoint').description('SharePoint: sites, document libraries and their files');
  addSites(sp, deps, sink);
  addSite(sp, deps, sink);
  addDrives(sp, deps, sink);
  addList(sp, deps, sink);
  addDownload(sp, deps, sink);
}
