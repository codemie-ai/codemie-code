/**
 * Group `people`: `find <query>` over the people you work with (or your contacts with `--contacts`), and `org` for
 * your manager, direct reports and frequent colleagues.
 */

import type { Command } from 'commander';
import { ensureScopes, type ScopeNeed } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { MsgraphError } from '../errors.js';
import { createGraphClient, type GraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget } from '../graph/target.js';
import {
  addListFlags,
  declareCommand,
  emitList,
  pageTokenFor,
  processSink,
  registerShaper,
  resolveListFlags,
  resolveListTarget,
  runAction,
  writeJson,
  type OutputSink,
  type Shaped,
} from '../output.js';

/** What a test replaces; production passes none. */
export interface PeopleGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

interface RawPerson {
  displayName?: string | null;
  scoredEmailAddresses?: Array<{ address?: string }>;
  emailAddresses?: Array<{ address?: string }>;
  mail?: string | null;
  userPrincipalName?: string | null;
  jobTitle?: string | null;
  companyName?: string | null;
  department?: string | null;
  officeLocation?: string | null;
}

const PERSON_FIELDS = ['name', 'emails', 'title', 'department', 'company', 'office'] as const;

function shapePerson(raw: RawPerson): Shaped {
  return {
    name: raw.displayName ?? null,
    emails: [
      ...new Set(
        [...(raw.scoredEmailAddresses ?? []).map((a) => a.address), ...(raw.emailAddresses ?? []).map((a) => a.address), raw.mail, raw.userPrincipalName].filter((a): a is string => Boolean(a))
      ),
    ],
    title: raw.jobTitle ?? null,
    department: raw.department ?? null,
    company: raw.companyName ?? null,
    office: raw.officeLocation ?? null,
  };
}

registerShaper('person', {
  fields: PERSON_FIELDS,
  shape: (raw) => shapePerson(raw as RawPerson),
  line: (p) => [p.name, (p.emails as string[])[0], p.title].filter(Boolean).join(' | '),
});
declareCommand({ command: 'people find', shaper: 'person', defaultLimit: 8, hardCap: 25, scopes: [['People.Read'], ['Contacts.Read']] });

const FIND_NEEDS: readonly ScopeNeed[] = ['People.Read'];
const CONTACT_NEEDS: readonly ScopeNeed[] = ['Contacts.Read'];

/** Graph's HTTP status inside a client error message ("Graph answered 404"), when there is one. */
function statusOf(error: unknown): number | undefined {
  if (!(error instanceof MsgraphError)) return undefined;
  const match = /Graph answered (\d{3})/.exec(error.message);
  return match ? Number.parseInt(match[1], 10) : undefined;
}

function searchText(value: string): string {
  return value.replace(/["\\]/g, ' ').trim();
}

interface Runtime {
  env: MsgraphEnv;
  tokens: TokenSource;
  client: GraphClient;
}

function runtimeOf(deps: PeopleGroupDeps): Runtime {
  const env = deps.env ?? getMsgraphEnv();
  const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
  return { env, tokens, client: createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {}) };
}

export function registerPeopleGroup(parent: Command, deps: PeopleGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;
  const people = parent.command('people').description('Find colleagues and contacts, show your manager and reports');

  addListFlags(people.command('find <query>').description('Find people you work with (default 8, at most 25)'))
    .option('--contacts', 'Search your contacts instead')
    .action(async (query: string, raw: { contacts?: boolean; json?: boolean; fields?: string; limit?: string; all?: boolean; page?: string }) =>
      runAction(raw.json === true, async () => {
        const flags = resolveListFlags('people find', raw);
        const { env, tokens, client } = runtimeOf(deps);
        ensureScopes(await tokens.getToken(), raw.contacts ? CONTACT_NEEDS : FIND_NEEDS);
        const first = (): URL =>
          buildTarget(env, raw.contacts ? '/me/contacts' : '/me/people', {
            $top: String(flags.limit),
            $search: `"${searchText(query)}"`,
            ...(raw.contacts ? { $select: 'displayName,emailAddresses,jobTitle,department,companyName,officeLocation' } : {}),
          });
        const result = await client.page<RawPerson>(resolveListTarget(env, 'people find', flags.page, first), { limit: flags.limit });
        emitList({ command: 'people find', items: result.items, flags, total: result.total, nextToken: result.nextLink ? pageTokenFor('people find', result.nextLink) : undefined, more: result.more }, sink);
      }, sink)
    );

  people
    .command('org')
    .description('Your manager and direct reports (both, with frequent colleagues, when no flag is given)')
    .option('--manager', 'Only your manager')
    .option('--reports', 'Only your direct reports')
    .option('--json', 'Print the stable JSON shape')
    .action(async (raw: { manager?: boolean; reports?: boolean; json?: boolean }) =>
      runAction(raw.json === true, async () => {
        const { env, tokens, client } = runtimeOf(deps);
        const summary = !raw.manager && !raw.reports;
        ensureScopes(await tokens.getToken(), summary ? ['User.Read', 'People.Read'] : ['User.Read']);

        const manager = async (): Promise<Shaped | null> => {
          try {
            return shapePerson(await client.getJson<RawPerson>(buildTarget(env, '/me/manager')));
          } catch (error) {
            if (statusOf(error) === 404) return null;
            throw error;
          }
        };
        const reports = async (): Promise<Shaped[]> => {
          const data = await client.getJson<{ value?: RawPerson[] }>(buildTarget(env, '/me/directReports', { $select: 'displayName,mail,userPrincipalName,jobTitle,department,companyName,officeLocation' }));
          return (data.value ?? []).map(shapePerson);
        };

        const doc: Record<string, unknown> = {};
        const lines: string[] = [];
        if (raw.manager || summary) {
          const m = await manager();
          doc.manager = m;
          if (raw.manager) lines.push(m ? `Manager: ${String(m.name)} <${String((m.emails as string[])[0] ?? '')}>\nTitle  : ${String(m.title ?? 'N/A')}` : 'No manager found (you may be at the top of the org).');
          else if (m) lines.push(`Manager: ${String(m.name)}`);
        }
        if (raw.reports || summary) {
          const r = await reports();
          if (summary) {
            doc.direct_reports = r.length;
            lines.push(`Direct Reports: ${r.length}`);
          } else {
            doc.reports = r;
            lines.push(`Direct Reports (${r.length}):`, ...r.map((p) => `  ${String(p.name ?? '').padEnd(30)}  ${String((p.emails as string[])[0] ?? '')}`));
          }
        }
        if (summary) {
          const colleagues = await client.getJson<{ value?: RawPerson[] }>(buildTarget(env, '/me/people', { $top: '5' }));
          const names = (colleagues.value ?? []).map((p) => p.displayName).filter((n): n is string => Boolean(n));
          doc.colleagues = names;
          lines.push('', 'Frequent colleagues:', ...names.map((n) => `  ${n}`));
        }
        if (raw.json) writeJson(sink, doc);
        else sink.writeOut(`${lines.join('\n')}\n`);
      }, sink)
    );
}
