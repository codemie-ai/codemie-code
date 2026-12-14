/**
 * Group `search`: Microsoft Search over mail, Teams chat messages and files. One `/search/query` request is sent per
 * entity type and the hits are merged. A kind that fails, or whose scope the token lacks, is reported in `errors`
 * and the other kinds still return (AC12, AC28); only when every kind lacks its scope does the command exit 2.
 */

import type { Command } from 'commander';
import { ensureScopes, grantedScopes, hasScope, type ScopeNeed } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError, formatErrorLine, invalidInput } from '../errors.js';
import { createGraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget } from '../graph/target.js';
import {
  addOutputFlags,
  declareCommand,
  fmtLocal,
  getShaper,
  parseFields,
  processSink,
  registerShaper,
  resolveListFlags,
  runAction,
  writeJson,
  type OutputSink,
  type Shaped,
} from '../output.js';
import { DRIVE_ITEM_FIELDS, shapeDriveItem, type RawDriveItem } from './drive-item.js';

/** What a test replaces; production passes none. */
export interface SearchGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

type Kind = 'mail' | 'chats' | 'files';

interface KindSpec {
  entity: string;
  needs: readonly ScopeNeed[];
  /** KQL property for the sender (or modifier) and for the date filter. */
  fromProp: string;
  dateProp: string;
}

const KINDS: Readonly<Record<Kind, KindSpec>> = {
  mail: { entity: 'message', needs: [['Mail.Read', 'Mail.ReadWrite']], fromProp: 'from', dateProp: 'received' },
  chats: { entity: 'chatMessage', needs: [['Chat.Read', 'Chat.ReadWrite']], fromProp: 'from', dateProp: 'sent' },
  files: { entity: 'driveItem', needs: [['Files.Read', 'Files.ReadWrite', 'Sites.Read.All']], fromProp: 'lastModifiedBy', dateProp: 'lastModifiedTime' },
};
const KIND_NAMES = Object.keys(KINDS) as Kind[];

interface RawResource extends RawDriveItem {
  subject?: string;
  summary?: string;
  bodyPreview?: string;
  from?: { emailAddress?: { name?: string; address?: string }; user?: { displayName?: string } };
  sender?: { emailAddress?: { name?: string; address?: string } };
  receivedDateTime?: string;
  createdDateTime?: string;
  webLink?: string;
  chatId?: string;
}

interface RawHit {
  kind: Kind;
  hitId?: string;
  summary?: string;
  resource?: RawResource;
}

/** Highlight markup Microsoft Search puts into ids and text. */
export function stripMarkup(text: string): string {
  return text.replace(/<\/?c0>|<ddd\s*\/>/g, '');
}

const clean = (value: string | null | undefined): string | null => (value === undefined || value === null ? null : stripMarkup(value));

const HIT_FIELDS = ['kind', 'id', 'title', 'at', 'by', 'url', 'summary', ...DRIVE_ITEM_FIELDS.filter((f) => !['id', 'name', 'at', 'by', 'url'].includes(f))] as const;

function shapeHit(raw: RawHit): Shaped {
  const r = raw.resource ?? {};
  if (raw.kind === 'files') {
    const item = shapeDriveItem(r);
    const { name, ...rest } = item;
    return { ...rest, kind: 'files', id: clean(r.id ?? raw.hitId) ?? item.id, title: clean(name as string | null), summary: clean(raw.summary) };
  }
  const sender = r.from?.emailAddress ?? r.sender?.emailAddress;
  return {
    kind: raw.kind,
    id: clean(r.id ?? raw.hitId),
    title: clean(r.subject ?? null),
    at: r.receivedDateTime ?? r.createdDateTime ?? null,
    by: clean(sender?.name ?? sender?.address ?? r.from?.user?.displayName ?? null),
    url: r.webLink ?? null,
    summary: clean(raw.summary ?? r.summary ?? r.bodyPreview ?? null),
    folder: null,
    size: null,
    ref: null,
  };
}

registerShaper('search hit', {
  fields: HIT_FIELDS,
  shape(raw: unknown): Shaped {
    return shapeHit(raw as RawHit);
  },
  line(item: Shaped): string {
    const when = typeof item.at === 'string' ? fmtLocal(item.at) : '';
    return [`[${String(item.kind)}]`, when, item.by, item.title ?? item.summary, item.id].filter(Boolean).join(' | ');
  },
});
declareCommand({ command: 'search', shaper: 'search hit', defaultLimit: 10, hardCap: 50, scopes: [] });

interface KindError {
  kind: Kind;
  code: string;
  message: string;
}

function kqlFor(spec: KindSpec, query: string, from: string | undefined, days: number | undefined): string {
  const parts = [query.trim()];
  if (from) parts.push(`${spec.fromProp}:${from}`);
  if (days !== undefined) {
    const since = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    parts.push(`${spec.dateProp}>=${since}`);
  }
  return parts.join(' ');
}

function parseKinds(raw: string | undefined): Kind[] {
  if (raw === undefined) return [...KIND_NAMES];
  const wanted = raw.split(',').map((k) => k.trim().toLowerCase()).filter(Boolean);
  const unknown = wanted.filter((k) => !Object.hasOwn(KINDS, k));
  if (wanted.length === 0 || unknown.length > 0) {
    throw invalidInput(`Unknown kind${unknown.length > 1 ? 's' : ''}: ${unknown.join(', ') || '(none)'}. Valid kinds: ${KIND_NAMES.join(', ')}`);
  }
  return [...new Set(wanted)] as Kind[];
}

function parseDays(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!/^\d+$/.test(raw.trim()) || Number.parseInt(raw, 10) < 1) throw invalidInput('--days must be a positive whole number.');
  return Number.parseInt(raw, 10);
}

interface SearchResponse {
  value?: Array<{ hitsContainers?: Array<{ hits?: Array<{ hitId?: string; summary?: string; resource?: RawResource }> }> }>;
}

export function registerSearchGroup(parent: Command, deps: SearchGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;

  addOutputFlags(parent.command('search <query>').description('Search mail, Teams chats and files (one request per kind)'))
    .option('--in <list>', `Comma list of ${KIND_NAMES.join(', ')} (default all)`)
    .option('--kinds <list>', 'Alias of --in')
    .option('--from <who>', 'Only items from this sender (an email address)')
    .option('--days <n>', 'Only items from the last n days')
    .option('--limit <n>', 'Hits per kind (default 10, at most 50)')
    .action(async (query: string, raw: { json?: boolean; fields?: string; in?: string; kinds?: string; from?: string; days?: string; limit?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('search', raw);
        const kinds = parseKinds(raw.in ?? raw.kinds);
        const days = parseDays(raw.days);
        if (!query.trim()) throw invalidInput('The search query is empty.');
        const from = raw.from?.trim() || undefined;
        if (from && /\s/.test(from)) throw invalidInput('--from must be one address, without spaces.');

        const env = deps.env ?? getMsgraphEnv();
        const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
        const client = createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {});
        const token = await tokens.getToken();

        const errors: KindError[] = [];
        const runnable: Kind[] = [];
        const scopes = grantedScopes(token);
        const granted = scopes ? new Set(scopes.map((s) => s.toLowerCase())) : undefined;
        for (const kind of kinds) {
          if (granted && !KINDS[kind].needs.every((need) => hasScope(granted, need))) {
            errors.push({ kind, code: 'scope_not_granted', message: `The signed-in token does not carry the scope for ${kind} search.` });
          } else {
            runnable.push(kind);
          }
        }
        if (runnable.length === 0) ensureScopes(token, kinds.flatMap((k) => KINDS[k].needs));

        const settled = await Promise.all(
          runnable.map(async (kind): Promise<{ kind: Kind; hits: RawHit[] } | KindError> => {
            const spec = KINDS[kind];
            try {
              const response = await client.send({
                method: 'POST',
                url: buildTarget(env, '/search/query'),
                body: { kind: 'json', value: { requests: [{ entityTypes: [spec.entity], query: { queryString: kqlFor(spec, query, from, days) }, from: 0, size: flags.limit }] } },
                isRead: true,
              });
              const hits = ((response.data as SearchResponse | undefined)?.value ?? []).flatMap((v) => v.hitsContainers ?? []).flatMap((c) => c.hits ?? []);
              return { kind, hits: hits.map((h) => ({ ...h, kind })) };
            } catch (error) {
              if (!(error instanceof MsgraphError)) throw error;
              return { kind, code: error.code, message: error.message };
            }
          })
        );

        const results = settled.filter((r): r is { kind: Kind; hits: RawHit[] } => 'hits' in r);
        errors.push(...settled.filter((r): r is KindError => 'code' in r));
        if (results.length === 0 && errors.some((e) => e.code !== 'scope_not_granted')) {
          const first = errors.find((e) => e.code !== 'scope_not_granted') as KindError;
          throw new MsgraphError(first.code === 'not_signed_in' ? 'not_signed_in' : 'graph_error', first.message);
        }

        const shaper = getShaper('search hit');
        const fields = parseFields('search hit', raw.fields);
        const order = (k: Kind): number => kinds.indexOf(k);
        const items = results
          .sort((a, b) => order(a.kind) - order(b.kind))
          .flatMap((r) => r.hits)
          .map((h) => shaper.shape(h));
        errors.sort((a, b) => order(a.kind) - order(b.kind));

        if (raw.json) {
          writeJson(sink, {
            query,
            results: items.map((i) => (fields ? Object.fromEntries(fields.filter((f) => f in i).map((f) => [f, i[f]])) : i)),
            errors: errors.map((e) => ({ kind: e.kind, message: e.message })),
          });
          return;
        }
        for (const item of items) sink.writeOut(`${shaper.line(item)}\n`);
        if (items.length === 0) sink.writeOut('No results.\n');
        for (const e of errors) sink.writeErr(`${formatErrorLine(new MsgraphError(e.code === 'scope_not_granted' ? 'scope_not_granted' : 'graph_error', `${e.kind}: ${e.message}`))}\n`);
      }, sink)
    );
}
