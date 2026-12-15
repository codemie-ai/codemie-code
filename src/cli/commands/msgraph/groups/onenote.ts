/**
 * Group `onenote`: notebooks, sections and pages. `read` prints a page as plain text (the HTML is reduced, never
 * printed); `create` writes a page through the write gate. Groups do not import each other.
 */

import type { Command } from 'commander';
import type { ScopeNeed } from '../auth/scopes.js';
import { escapeHtml, htmlToText } from '../body.js';
import { buildTarget, encodeSegment } from '../graph/target.js';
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
  toUtcIso,
  writeJson,
  type OutputSink,
  type RawListFlags,
  type Shaped,
} from '../output.js';
import { authorise, createRuntime, type GroupDeps, type Runtime } from '../runtime.js';
import { resolveBody, runWrite } from '../write.js';

export type OnenoteGroupDeps = GroupDeps;

export const NOTES_READ: readonly ScopeNeed[] = ['Notes.Read'];
export const NOTES_WRITE: readonly ScopeNeed[] = ['Notes.ReadWrite'];
const PAGE_MAX = 200;
/** OneNote serves at most 100 items per request; `--limit` up to 200 is made of pages. */
const GRAPH_TOP_MAX = 100;
const ROOT = '/me/onenote';

interface RawNotebook {
  id?: string;
  displayName?: string;
  lastModifiedDateTime?: string;
}

interface RawPage {
  id?: string;
  title?: string;
  lastModifiedDateTime?: string;
  links?: { oneNoteWebUrl?: { href?: string } };
}

function shapeContainer(raw: RawNotebook): Shaped {
  return { id: raw.id ?? null, name: raw.displayName ?? null, at: toUtcIso(raw.lastModifiedDateTime) ?? null };
}

function shapePage(raw: RawPage): Shaped {
  return { id: raw.id ?? null, title: raw.title ?? null, at: toUtcIso(raw.lastModifiedDateTime) ?? null, url: raw.links?.oneNoteWebUrl?.href ?? null };
}

for (const name of ['onenote notebook', 'onenote section']) {
  registerShaper(name, { fields: ['id', 'name', 'at'], shape: (raw) => shapeContainer(raw as RawNotebook), line: (i) => [i.name, i.at].filter(Boolean).join(' | ') });
}
registerShaper('onenote page', { fields: ['id', 'title', 'at', 'url'], shape: (raw) => shapePage(raw as RawPage), line: (i) => [i.title, i.at, i.url].filter(Boolean).join(' | ') });
registerShaper('onenote page text', {
  fields: ['id', 'title', 'at', 'url', 'text'],
  shape: (raw) => shapePage(raw as RawPage),
  line: (i) => [i.title, i.at, i.url].filter(Boolean).join(' | '),
});

declareCommand({ command: 'onenote notebooks', shaper: 'onenote notebook', defaultLimit: 20, hardCap: PAGE_MAX, scopes: NOTES_READ });
declareCommand({ command: 'onenote sections', shaper: 'onenote section', defaultLimit: 20, hardCap: PAGE_MAX, scopes: NOTES_READ });
declareCommand({ command: 'onenote pages', shaper: 'onenote page', defaultLimit: 10, hardCap: PAGE_MAX, scopes: NOTES_READ });
declareCommand({ command: 'onenote search', shaper: 'onenote page', defaultLimit: 20, hardCap: PAGE_MAX, scopes: NOTES_READ });

/** Registers one paged list command whose route (and optional query) comes from the argument. */
function addPagedList(
  one: Command,
  deps: OnenoteGroupDeps,
  sink: OutputSink,
  spec: { name: string; arg: string; description: string; route: (arg: string) => { path: string; query?: Record<string, string> } }
): void {
  const command = `onenote ${spec.name}`;
  addListFlags(one.command(`${spec.name} ${spec.arg}`).description(spec.description)).action(async (arg: string, raw: RawListFlags) =>
    runAction(raw.json === true, async () => {
      const flags = resolveListFlags(command, raw);
      const rt = createRuntime(deps);
      await authorise(rt, NOTES_READ);
      const { path, query } = spec.route(arg);
      const first = (): URL => buildTarget(rt.env, path, { ...query, $top: pageTop(flags.limit, GRAPH_TOP_MAX) });
      const result = await rt.client.page<unknown>(resolveListTarget(rt.env, command, flags.page, first), { limit: flags.limit });
      emitList({ command, items: result.items, flags, nextToken: result.nextLink ? pageTokenFor(command, result.nextLink) : undefined, more: result.more }, sink);
    }, sink)
  );
}

/** Registers `onenote notebooks`, which takes no argument. */
function addNotebooks(one: Command, deps: OnenoteGroupDeps, sink: OutputSink): void {
  addListFlags(one.command('notebooks').description('List your OneNote notebooks')).action(async (raw: RawListFlags) =>
    runAction(raw.json === true, async () => {
      const flags = resolveListFlags('onenote notebooks', raw);
      const rt = createRuntime(deps);
      await authorise(rt, NOTES_READ);
      const first = (): URL => buildTarget(rt.env, `${ROOT}/notebooks`, { $top: pageTop(flags.limit, GRAPH_TOP_MAX) });
      const result = await rt.client.page<RawNotebook>(resolveListTarget(rt.env, 'onenote notebooks', flags.page, first), { limit: flags.limit });
      emitList({ command: 'onenote notebooks', items: result.items, flags, nextToken: result.nextLink ? pageTokenFor('onenote notebooks', result.nextLink) : undefined, more: result.more }, sink);
    }, sink)
  );
}

/** The page's metadata and its content reduced to plain text. */
async function readPage(rt: Runtime, page: string): Promise<Shaped> {
  const base = `${ROOT}/pages/${encodeSegment(page)}`;
  const meta = await rt.client.getJson<RawPage>(buildTarget(rt.env, base));
  const html = await rt.client.getText(buildTarget(rt.env, `${base}/content`), 'text/html');
  return { ...shapePage(meta), text: htmlToText(html) };
}

/** Registers `onenote read`. */
function addRead(one: Command, deps: OnenoteGroupDeps, sink: OutputSink): void {
  addOutputFlags(one.command('read <page>').description('Print a page as plain text')).action(async (page: string, raw: { json?: boolean; fields?: string }) =>
    runAction(raw.json === true, async () => {
      const fields = parseFields('onenote page text', raw.fields);
      const rt = createRuntime(deps);
      await authorise(rt, NOTES_READ);
      const shaped = await readPage(rt, page);
      if (raw.json) writeJson(sink, pickFields(shaped, fields));
      else sink.writeOut(`${getShaper('onenote page text').line(shaped)}\n\n${shaped.text as string}\n`);
    }, sink)
  );
}

interface CreateFlags {
  section: string;
  title: string;
  file?: string;
  text?: string;
  ai?: string;
  yes?: boolean;
  json?: boolean;
}

/** Registers `onenote create`. */
function addCreate(one: Command, deps: OnenoteGroupDeps, sink: OutputSink): void {
  one
    .command('create')
    .description('Create a page in a section. Dry run unless --yes')
    .requiredOption('--section <id>', 'The section to add the page to')
    .requiredOption('--title <title>', 'The page title')
    .option('--file <markdown>', 'The page body from a Markdown file')
    .option('--text <text>', 'The page body as short plain text')
    .option('--ai <model>', 'Add a line saying the page was written or edited by this model')
    .option('--yes', 'Create the page for real')
    .option('--json', 'Print the stable JSON shape')
    .action(async (raw: CreateFlags) =>
      runAction(raw.json === true, async () => {
        const body = await resolveBody({ file: raw.file, text: raw.text, ai: raw.ai });
        const rt = createRuntime(deps);
        await runWrite({
          env: rt.env,
          yes: raw.yes === true,
          sink,
          checkAt: 'Check the OneNote section before trying again; the request was not repeated.',
          would: () => ({ section: raw.section, title: raw.title, text: body.text }),
          validate: async () => void (await authorise(rt, NOTES_WRITE)),
          perform: async () => {
            const html = `<!DOCTYPE html><html><head><title>${escapeHtml(raw.title)}</title></head><body>${body.html}</body></html>`;
            const response = await rt.client.send({
              method: 'POST',
              url: buildTarget(rt.env, `${ROOT}/sections/${encodeSegment(raw.section)}/pages`),
              body: { kind: 'text', text: html, contentType: 'text/html' },
            });
            return shapePage((response.data ?? {}) as RawPage);
          },
        });
      }, sink)
    );
}

/** Registers the `onenote` group on the `msgraph` command. */
export function registerOnenoteGroup(parent: Command, deps: OnenoteGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const one = parent.command('onenote').description('OneNote: notebooks, sections and pages');
  addNotebooks(one, deps, sink);
  addPagedList(one, deps, sink, {
    name: 'sections',
    arg: '<notebook>',
    description: 'List the sections of a notebook',
    route: (id) => ({ path: `${ROOT}/notebooks/${encodeSegment(id)}/sections` }),
  });
  addPagedList(one, deps, sink, {
    name: 'pages',
    arg: '<section>',
    description: 'List the pages of a section (10 by default)',
    route: (id) => ({ path: `${ROOT}/sections/${encodeSegment(id)}/pages` }),
  });
  addRead(one, deps, sink);
  addPagedList(one, deps, sink, {
    name: 'search',
    arg: '<query>',
    description: 'Search your pages by text',
    route: (q) => ({ path: `${ROOT}/pages`, query: { $search: `"${q.replace(/"/g, '\\"')}"` } }),
  });
  addCreate(one, deps, sink);
}
