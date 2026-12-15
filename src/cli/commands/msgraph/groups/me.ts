/**
 * Command `me`: the signed-in user's profile. It is also the reference for wiring a group: validate the flags, take
 * one runtime per run (`createRuntime`), `authorise` the scopes the command needs, shape the answer, and run the whole
 * action inside `runAction` so any failure becomes one stderr line (or error document) and an exit code.
 */

import type { Command } from 'commander';
import { buildTarget } from '../graph/target.js';
import { addOutputFlags, getShaper, parseFields, pickFields, processSink, registerShaper, runAction, writeJson, type Shaped } from '../output.js';
import { authorise, createRuntime, type GroupDeps } from '../runtime.js';

export type MeGroupDeps = GroupDeps;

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
      const rt = createRuntime(deps);
      await authorise(rt, ['User.Read']);
      const raw = await rt.client.getJson<RawMe>(buildTarget(rt.env, '/me', { $select: 'id,displayName,mail,userPrincipalName,jobTitle,department,officeLocation' }));
      const shaper = getShaper('me');
      const shaped = shaper.shape(raw);
      if (flags.json) writeJson(sink, pickFields(shaped, fields));
      else sink.writeOut(`${shaper.line(shaped)}\n`);
    }, sink)
  );
}
