import { logger } from '@/utils/logger.js';
import { ConfigLoader } from '@/utils/config.js';
import { getRawGitOrigin, repoKeyFromRemote } from '@/utils/processes.js';
import type { OtlpHookContext } from '../OtlpAgentAdapter.js';
import { resolveHookCredentials } from '../hook-credentials.js';
import { resolveEmailFromCredentials } from '../identity-resolver.js';
import { loadHookConfig, resolveAnalyticsProject, type ProjectPolicy } from '../event-fields/identity-fields.js';
import { apiIdentity, ownerHash } from './api-identity.js';
import { launchMode, type FundingRoute, type RoutingResult } from './routing.js';
import { resolveConsent } from './consent-store.js';
import { parseProjectBinding, PROJECT_BINDING_ENV, type ProjectBindingState } from '@/utils/project-binding.js';
import { canonicalizePath } from '../project-allowlist.js';
import { createOrRead, isProxyOrigin, readRecord, recordFits, recordKey, touch, type EvidenceFields, type EvidenceRecord } from './record-store.js';
import type { PendingFields } from './owner-pending.js';
import { credentialFingerprint } from '@/providers/core/credential-owner.js';
import { NO_DESTINATION_HOLD, spoolSegment } from '@/agents/core/analytics-destination/spool-segment.js';
import type { AnalyticsDestination } from '@/cli/commands/shared/analytics-collection/destination.js';
import { readStoredDestination } from '@/agents/core/analytics-destination/stored-destination.js';
import { readConnectionRecord } from '@/cli/commands/proxy/daemon-manager.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';

/** Adapter-supplied facts the base cannot know (Claude organization, settings.json routing). */
export interface EvidenceInputs {
  organization?: string;
  routing: RoutingResult;
  /** New publication contract: supplied by the adapter, frozen at the first stamp. Absent = legacy recording. */
  funding_route?: FundingRoute;
  collection_generation?: number;
  /** Set by an agent with its own collection controls: the record is then not tied to the Claude generation. */
  agent?: 'copilot-cli-otlp';
  /** A fresh session's start: its login may be resolved from the recorded profile while the daemon has no state yet. */
  recoverWithoutDaemon?: true;
  /** The ingest collection's owner-keyed identity (receiver-assigned owner): the record is keyed by it, no login is read. */
  ingestIdentity?: { api_identity: string; owner_hash: string };
}

/**
 * `detail` names the specific failure (e.g. `project_too_long`); `reason` stays the coarse category.
 * `pending` (with `no_owner`; for a session-proxy destination also with `no_credentials`): the hook-time facts and the
 * binding of the hold — the login fingerprint, or for a session-proxy destination its spool segment — so the events can
 * be held for that login or owner.
 */
export type StampResult =
  /** `fp`: fingerprint of the login the record was keyed with, so held events can be bound to it; `credentials`: that login, for the event identity. */
  | { ok: true; record: EvidenceRecord; fp: string; credentials?: SSOAuth }
  | { ok: false; reason: string; detail?: string; pending?: { fp: string; fields: PendingFields } };

/** `detail` of a stamp refused because the proxy profile's analytics project could not be looked up (no record is made). */
export const PROJECT_UNRESOLVED = 'project_unresolved';

/** The proxy profile's analytics project could not be looked up; nothing is stamped. */
class ProjectUnresolvedError extends Error {
  constructor() {
    super('analytics project unresolved');
    this.name = 'ProjectUnresolvedError';
  }
}

/** The hook-time facts of a new record, everything but the owner. Throws {@link ProjectUnresolvedError}. */
async function hookTimeFields(
  context: OtlpHookContext,
  inputs: EvidenceInputs,
  sessionId: string,
  api: string,
  policy: ProjectPolicy
): Promise<PendingFields> {
  const hookConfig = await loadHookConfig(context.cwd, { walk: policy.walkFromCwd });
  const configDir = hookConfig?.configDir ?? context.cwd;
  const resolved = await resolveAnalyticsProject(context.cwd, sessionId, policy, context.destination);
  // A fallback after a failed proxy lookup would become the session's project for good: refuse it, a later hook retries
  if (resolved.unresolved) throw new ProjectUnresolvedError();
  const project = resolved.project || undefined;
  // The origin travels from the resolver (pin → record), never re-derived: a proxy profile's project is 'profile'.
  const fromProxy = resolved.origin === 'proxy' && project !== undefined;
  const project_source = fromProxy ? 'profile' : await projectSource(project, hookConfig, configDir);
  const rawOrigin = await getRawGitOrigin(context.cwd);
  return {
    session_id: sessionId,
    launch_mode: launchMode(process.env),
    routed_via_codemie: inputs.routing.routed,
    routing_proof: inputs.routing.routing_proof,
    organization: inputs.organization,
    project,
    project_source,
    repo_key: rawOrigin ? repoKeyFromRemote(rawOrigin) : undefined,
    api_identity: api,
    profile: hookConfig?.config.name,
    projectBinding: projectBindingFor(project),
    ...(fromProxy ? { po: 'p' as const } : {}),
    ...(inputs.funding_route !== undefined ? { funding_route: inputs.funding_route, negotiate_publication: true as const } : {}),
    ...(inputs.agent ? { agent: inputs.agent } : {}),
    // The generation is scope evidence in its own right (a new-contract stamp always has one); never invented for a stamp without it.
    ...(inputs.funding_route !== undefined || inputs.collection_generation !== undefined ? { collection_generation: inputs.collection_generation ?? 0 } : {}),
  };
}

/** Facts to hold for a login whose owner is not known yet; nothing when there is no login or no usable API URL. */
async function pendingFor(
  auth: SSOAuth | null,
  context: OtlpHookContext,
  inputs: EvidenceInputs,
  sessionId: string,
  policy: ProjectPolicy
): Promise<{ pending: { fp: string; fields: PendingFields } } | Record<string, never>> {
  if (!auth) return {};
  try {
    const api = apiIdentity(auth.apiUrl);
    return { pending: { fp: credentialFingerprint(auth), fields: await hookTimeFields(context, inputs, sessionId, api, policy) } };
  } catch {
    return {};
  }
}

/**
 * Facts to hold when no usable login names the destination's owner at hook time (signed out, another account signed in,
 * or an email that cannot be verified). The hold is bound to the destination (its spool segment: environment and
 * owner), not to a login fingerprint, so a proxy of that owner on that environment can stamp it after sign-in; held
 * entries expire with the owner-pending retention window (24 hours). Held for a session-proxy destination, for a stored
 * background destination (`proxy connect`), and with no destination at all (`NO_DESTINATION_HOLD`: sent to the
 * destination connect saves, by the daemon that owns it). Nothing for a
 * do-not-send destination, one with no environment or owner, or a background destination built from the recorded
 * profile (a connection record and none stored: as before the stored destination).
 */
async function pendingForDestination(
  context: OtlpHookContext,
  inputs: EvidenceInputs,
  sessionId: string,
  policy: ProjectPolicy
): Promise<{ pending: { fp: string; fields: PendingFields } } | Record<string, never>> {
  try {
    const binding = await holdBinding(context.destination);
    if (!binding) return {};
    const api = binding.environmentUrl ? apiIdentity(binding.environmentUrl) : '';
    return { pending: { fp: binding.fp, fields: await hookTimeFields(context, inputs, sessionId, api, policy) } };
  } catch {
    return {};
  }
}

/** The destination a login-less batch is held for, with its binding; `null` when it is not held (see {@link pendingForDestination}). */
async function holdBinding(
  destination: AnalyticsDestination | null | undefined
): Promise<{ fp: string; environmentUrl: string } | null> {
  const bound = (d: AnalyticsDestination): { fp: string; environmentUrl: string } | null =>
    d.environmentUrl && d.owner ? { fp: spoolSegment(d), environmentUrl: d.environmentUrl } : null;
  if (destination?.source === 'session-proxy') return bound(destination);
  if (destination?.source === 'none') return null;
  const stored = await readStoredDestination();
  // A background destination is the stored one only while one is stored; otherwise it came from the recorded profile.
  if (destination?.source === 'background') return stored.kind === 'stored' ? bound(destination) : null;
  // No destination resolved: held unless a connection record names the profile (a failed recorded-profile lookup, as before).
  if (stored.kind === 'none' && (await readConnectionRecord())) return null;
  return { fp: NO_DESTINATION_HOLD, environmentUrl: '' };
}

/**
 * Origin of the project actually selected. Only a project equal to the config's own can name the config's
 * origin; an env- or pin-supplied project that differs has no attributable source ('none': project still sent).
 */
async function projectSource(
  project: string | undefined,
  hookConfig: Awaited<ReturnType<typeof loadHookConfig>>,
  configDir: string
): Promise<EvidenceFields['project_source']> {
  if (!project || !hookConfig || hookConfig.config.codeMieProject !== project) return 'none';
  try {
    const { projectOrigin: origin } = await ConfigLoader.resolveProfileIdentity(configDir, hookConfig.config.name);
    // The project may sit on the selected profile record itself, outside any workspace.
    return origin === 'none' ? 'profile' : origin;
  } catch {
    return 'none';
  }
}

/**
 * The launcher's binding state, only when it was computed for the project being stamped
 * (the launcher's own CODEMIE_PROJECT); otherwise omitted.
 */
function projectBindingFor(project: string | undefined): ProjectBindingState | undefined {
  const binding = parseProjectBinding(process.env[PROJECT_BINDING_ENV]);
  if (!binding) return undefined;
  const launched = process.env['CODEMIE_PROJECT']?.trim() || undefined;
  return launched === project ? binding : undefined;
}

/** Room a later consent reference takes on the record (`attachConsentRef`): reserved, so the folder never crowds it out. */
const CONSENT_REF_RESERVE = '0'.repeat(16);

/**
 * A new-contract record stamped without consent keeps the session's canonical folder (local only), so a consent
 * granted later can be matched to the session (`codemie proxy analytics resend`). Left out when it would not fit the
 * record limit: the stamp never fails because of it.
 */
async function withSessionFolder(fields: EvidenceFields, cwd: string): Promise<EvidenceFields> {
  if (fields.funding_route === undefined || !fields.project || fields.consent_ref) return fields;
  const session_folder = await canonicalizePath(cwd);
  return recordFits({ ...fields, session_folder, consent_ref: CONSENT_REF_RESERVE }) ? { ...fields, session_folder } : fields;
}

/**
 * Creates or reads the session's durable evidence record before anything is spooled.
 * A session-proxy hook stamps with `context.destination`, which is the destination the session's proxy recorded
 * (`OtlpAgentAdapter` reads it per session id; the launch's own until then): its project, environment and owner name the record, so a session
 * resumed under another profile keeps its first record; no daemon state is read for it.
 * Never throws. A failure carries a reason code only (no URL, email, org or path values).
 */
export async function stampEvidence(
  context: OtlpHookContext,
  inputs: EvidenceInputs,
  policy: ProjectPolicy = {}
): Promise<StampResult> {
  const sessionId = context.sessionId;
  if (!sessionId) return { ok: false, reason: 'session_id_absent' };
  try {
    const ingest = inputs.ingestIdentity;
    let auth: SSOAuth | null = null;
    let api: string;
    let owner: string;
    let fp: string;
    if (ingest) {
      api = ingest.api_identity;
      owner = ingest.owner_hash;
      fp = spoolSegment({ environmentUrl: api, owner });
    } else {
      auth = await resolveHookCredentials({
        recordedProfile: inputs.recoverWithoutDaemon === true,
        ...(context.destination ? { destination: context.destination } : {}),
      });
      const sessionProxy = context.destination?.source === 'session-proxy';
      if (!auth?.apiUrl) {
        return { ok: false, reason: 'no_credentials', ...(await pendingForDestination(context, inputs, sessionId, policy)) };
      }
      const email = resolveEmailFromCredentials(auth);
      if (!email) {
        const pending = sessionProxy
          ? await pendingForDestination(context, inputs, sessionId, policy)
          : await pendingFor(auth, context, inputs, sessionId, policy);
        return { ok: false, reason: 'no_owner', ...pending };
      }
      try {
        api = apiIdentity(auth.apiUrl);
      } catch {
        return { ok: false, reason: 'api_url_unparsable' };
      }
      owner = ownerHash(email);
      fp = credentialFingerprint(auth);
    }
    const credentials = auth ? { credentials: auth } : {};

    const key = recordKey(api, owner, sessionId);
    const found = await readRecord(key);
    if (found) {
      if (found.kind !== 'created' && found.kind !== 'existing') return { ok: false, reason: found.kind };
      await touch(key);
      return { ok: true, record: found.record, fp, ...credentials };
    }

    const hookFields = await hookTimeFields(context, inputs, sessionId, api, policy);
    // Explicit work consent is frozen as a path-free reference; only the new contract carries it, and only with a project.
    const consent_ref = hookFields.funding_route !== undefined && hookFields.project
      ? await resolveConsent({ owner_hash: owner, api_identity: api, project: hookFields.project, proxyProject: isProxyOrigin(hookFields) }, context.cwd)
      : undefined;
    const fields = await withSessionFolder({ ...hookFields, ...(consent_ref ? { consent_ref } : {}), owner_hash: owner }, context.cwd);
    let created = await createOrRead(key, fields);
    if (created.kind === 'evidence_capacity') {
      // At the cap: evict idle records whose sessions have no undelivered spool now, not at the next sweep.
      const { pendingSpoolSessionIds } = await import('@/providers/plugins/sso/proxy/plugins/otlp-spool/sweep.js');
      created = await createOrRead(key, fields, { pendingSessionIds: await pendingSpoolSessionIds() });
    }
    if (created.kind === 'created' || created.kind === 'existing') return { ok: true, record: created.record, fp, ...credentials };
    const detail = 'reason' in created && created.reason !== created.kind ? created.reason : undefined;
    return { ok: false, reason: created.kind, ...(detail ? { detail } : {}) };
  } catch (error) {
    logger.debug(`[evidence-stamp] failed: ${error instanceof Error ? error.name : 'error'}`);
    return { ok: false, reason: 'unavailable', ...(error instanceof ProjectUnresolvedError ? { detail: PROJECT_UNRESOLVED } : {}) };
  }
}
