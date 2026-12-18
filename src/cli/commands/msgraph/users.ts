/** User lookup shared by the groups that address a person by email (calendar, teams, planner). */

import { MsgraphError } from './errors.js';
import { buildTarget, encodeSegment } from './graph/target.js';
import type { Runtime } from './runtime.js';

interface UserRecord {
  id?: string;
  displayName?: string;
}

/** The id and display name of the user with this email or user principal name; no match is a `graph_error`. */
export async function lookupUser(rt: Runtime, email: string): Promise<{ id: string; displayName: string }> {
  const user = await rt.client.getJson<UserRecord>(buildTarget(rt.env, `/users/${encodeSegment(email)}`, { $select: 'id,displayName' }));
  if (!user.id) throw new MsgraphError('graph_error', `No user was found for ${email}.`);
  return { id: user.id, displayName: user.displayName ?? email };
}
