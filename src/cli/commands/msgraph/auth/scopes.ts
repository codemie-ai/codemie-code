/**
 * The delegated scope set `codemie msgraph` signs in with, and the check of a token's granted scopes (`scp` claim).
 * The set is the 24 scopes the former skill script requested; it is not configurable.
 */

import { ADMIN_CONSENT_HINT, MsgraphError } from '../errors.js';

export const DEFAULT_SCOPES: readonly string[] = Object.freeze([
  'User.Read',
  'Mail.Read',
  'Mail.ReadWrite',
  'Mail.Send',
  'Calendars.Read',
  'Calendars.ReadWrite',
  'Files.Read',
  'Files.ReadWrite',
  'Sites.Read.All',
  'Sites.ReadWrite.All',
  'Chat.Read',
  'Chat.ReadWrite',
  'ChannelMessage.Read.All',
  'ChannelMessage.Send',
  'OnlineMeetingTranscript.Read.All',
  'OnlineMeetings.Read',
  'People.Read',
  'Contacts.Read',
  'offline_access',
  'Notes.Read',
  'Notes.ReadWrite',
  'OnlineMeetingAiInsight.Read.All',
  'Tasks.ReadWrite',
  'Group.Read.All',
]);

export const SCOPE_STRING: string = DEFAULT_SCOPES.join(' ');

/** A needed scope: one name, or a list of alternatives of which one is enough (`Mail.Read` or `Mail.ReadWrite`). */
export type ScopeNeed = string | readonly string[];

/** The payload of a JWT, or null when the token is not a readable JWT. The signature is not checked. */
export function decodeJwtPayload(token: string): Record<string, unknown> | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return payload !== null && typeof payload === 'object' && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** The scopes in the token's `scp` claim, or null when the claim is absent or unreadable (the check is then skipped). */
export function grantedScopes(token: string): string[] | null {
  const scp = decodeJwtPayload(token)?.scp;
  if (typeof scp !== 'string') return null;
  const scopes = scp.split(/\s+/).filter(Boolean);
  return scopes.length > 0 ? scopes : null;
}

/** Whether `need` is satisfied by `granted` (a lower-cased set). */
export function hasScope(granted: ReadonlySet<string>, need: ScopeNeed): boolean {
  const alternatives = typeof need === 'string' ? [need] : need;
  return alternatives.some((scope) => granted.has(scope.toLowerCase()));
}

/**
 * Throw `scope_not_granted` (exit 2) naming each missing scope when the token's `scp` lacks one of `needs`.
 * Does nothing when `scp` is unreadable: a Graph 403 then stays a `graph_error`.
 */
export function ensureScopes(token: string, needs: readonly ScopeNeed[]): void {
  const scopes = grantedScopes(token);
  if (!scopes) return;
  const granted = new Set(scopes.map((scope) => scope.toLowerCase()));
  const missing = needs.filter((need) => !hasScope(granted, need));
  if (missing.length === 0) return;
  const names = missing.map((need) => (typeof need === 'string' ? need : need.join(' or ')));
  throw new MsgraphError('scope_not_granted', `The signed-in token does not carry the scope ${names.join(', ')}.`, {
    hint: ADMIN_CONSENT_HINT,
  });
}
