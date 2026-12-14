/**
 * Command `me`: the signed-in user's profile. It is also the reference for wiring a group: take the env once,
 * build one token provider and one Graph client per run, call `ensureScopes`, shape the answer, and run the whole
 * action inside `runAction` so any failure becomes one stderr line (or error document) and an exit code.
 */

import type { Command } from 'commander';
import { ensureScopes } from '../auth/scopes.js';
import { createTokenProvider, type LoginDeps } from '../auth/login.js';
import { getMsgraphEnv, type MsgraphEnv } from '../env.js';
import { createGraphClient, type TokenSource } from '../graph/send.js';
import { buildTarget } from '../graph/target.js';
import { addOutputFlags, getShaper, parseFields, processSink, registerShaper, runAction, writeJson, type OutputSink, type Shaped } from '../output.js';

/** What a test replaces; production passes none. */
export interface MeGroupDeps {
  env?: MsgraphEnv;
  sink?: OutputSink;
  fetch?: typeof fetch;
  tokens?: TokenSource;
  login?: LoginDeps;
}

interface RawMe {
  id?: string;
  displayName?: string;
  mail?: string | null;
  userPrincipalName?: string;
  jobTitle?: string | null;
  department?: string | null;
  officeLocation?: string | null;
}

const ME_FIELDS = ['id', 'name', 'email', 'upn', 'job_title', 'department', 'office'] as const;

registerShaper('me', {
  fields: ME_FIELDS,
  shape(raw: unknown): Shaped {
    const me = raw as RawMe;
    return {
      id: me.id ?? null,
      name: me.displayName ?? null,
      email: me.mail ?? null,
      upn: me.userPrincipalName ?? null,
      job_title: me.jobTitle ?? null,
      department: me.department ?? null,
      office: me.officeLocation ?? null,
    };
  },
  line(item: Shaped): string {
    return [item.name, item.email ?? item.upn, item.job_title].filter(Boolean).join(' | ');
  },
});

export function registerMeGroup(parent: Command, deps: MeGroupDeps = {}): void {
  const sink = deps.sink ?? processSink;

  addOutputFlags(parent.command('me').description('Show your own profile')).action(async (flags: { json?: boolean; fields?: string }) =>
    runAction(flags.json === true, async () => {
      const fields = parseFields('me', flags.fields);
      const env = deps.env ?? getMsgraphEnv();
      const tokens = deps.tokens ?? createTokenProvider(env, { ...(deps.fetch ? { fetch: deps.fetch } : {}), ...deps.login });
      const client = createGraphClient(env, tokens, deps.fetch ? { fetch: deps.fetch } : {});

      ensureScopes(await tokens.getToken(), ['User.Read']);
      const raw = await client.getJson<RawMe>(buildTarget(env, '/me', { $select: 'id,displayName,mail,userPrincipalName,jobTitle,department,officeLocation' }));
      const shaper = getShaper('me');
      const shaped = shaper.shape(raw);
      const kept = fields ? Object.fromEntries(Object.entries(shaped).filter(([key]) => fields.includes(key))) : shaped;
      if (flags.json) writeJson(sink, kept);
      else sink.writeOut(`${shaper.line(shaped)}\n`);
    }, sink)
  );
}
