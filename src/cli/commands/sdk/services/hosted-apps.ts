import type {
  CodeMieClient,
  HostedApplication,
  HostedApplicationCapabilities,
  HostedApplicationListParams,
  HostedApplicationService,
  HostedApplicationValidationReport,
  HostedApplicationVersion,
} from 'codemie-sdk';
import { getUserProfile } from './users.js';

export interface HostedAppRow {
  id: string;
  name: string;
  project: string | null;
  creator: string | null;
  active_version_id: string | null;
  has_active_version: boolean;
}

export interface HostedAppDetails {
  app: HostedApplication;
  etag: string | null;
  versions: HostedApplicationVersion[];
  validation?: HostedApplicationValidationReport;
  link: string | null;
}

/**
 * Link a person opens to view an app. Taken only from the platform's launch
 * policy; no local setting changes the origin. Null when the origin is absent.
 */
export function appLink(caps: HostedApplicationCapabilities, appId: string): string | null {
  const origins = caps.launch_policy?.ui_origins;
  if (!Array.isArray(origins)) return null;
  const first: unknown = origins[0];
  if (typeof first !== 'string' || first.length === 0) return null;
  return `${first.replace(/\/+$/, '')}/apps/${appId}/view`;
}

/**
 * The list row of an app: id, name, project, creator, and the live version id or whether one exists.
 *
 * @param app - An app as the SDK returns it
 * @returns The row `list` prints and outputs under --json
 */
export function toAppRow(app: HostedApplication): HostedAppRow {
  return {
    id: app.id,
    name: app.name,
    project: app.project ?? null,
    creator: app.created_by?.name ?? app.created_by?.username ?? null,
    active_version_id: app.active_version_id ?? null,
    has_active_version: app.has_active_version,
  };
}

/**
 * One page of the hosted app catalog, as list rows.
 *
 * @param client - An authenticated SDK client
 * @param params - The SDK catalog filters, passed as given
 * @returns The rows of the page and the cursor of the next one (null on the last page)
 * @throws The SDK's hosted error (ApiError or a HostedAppError subclass) when the platform refuses the read
 */
export async function listHostedApps(
  client: CodeMieClient,
  params: HostedApplicationListParams,
): Promise<{ items: HostedAppRow[]; next_cursor: string | null }> {
  const res = await client.hostedApplications.listApplications(params);
  return { items: res.items.map(toAppRow), next_cursor: res.next_cursor ?? null };
}

/**
 * The link of an app, or null when the platform gives no origin or the capabilities read fails: the link
 * is extra information, so a failed lookup never fails the command that asked for it.
 *
 * @param svc - The SDK's hosted application service
 * @param appId - The app to link to
 * @returns The app link, or null
 */
export async function appLinkOrNull(svc: HostedApplicationService, appId: string): Promise<string | null> {
  return svc.capabilities().then(
    (caps) => appLink(caps, appId),
    () => null,
  );
}

/** Every version of one app, all pages, in the order the platform lists them (newest first). */
async function allVersions(svc: HostedApplicationService, appId: string): Promise<HostedApplicationVersion[]> {
  const versions: HostedApplicationVersion[] = [];
  let cursor: string | undefined;
  do {
    const page = await svc.listVersions(appId, cursor ? { cursor } : undefined);
    versions.push(...page.items);
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return versions;
}

/**
 * An app with its etag, all its versions and its link, plus the validation report of `versionId` when given.
 *
 * @param client - An authenticated SDK client
 * @param appId - The app to read
 * @param versionId - A version whose validation report to add
 * @returns The details `get` prints and outputs under --json; `link` is null when the capabilities read fails
 * @throws The SDK's hosted error (ApiError or a HostedAppError subclass) when the app, its versions or the
 *   report cannot be read
 */
export async function getAppDetails(
  client: CodeMieClient,
  appId: string,
  versionId?: string,
): Promise<HostedAppDetails> {
  const svc = client.hostedApplications;
  const [app, versions, link] = await Promise.all([
    svc.getApplication(appId),
    allVersions(svc, appId),
    appLinkOrNull(svc, appId),
  ]);
  const details: HostedAppDetails = {
    app,
    etag: app.etag ?? null,
    versions,
    link,
  };
  if (versionId) {
    details.validation = await svc.getVersionValidation(appId, versionId, undefined);
  }
  return details;
}

export interface OpenUpload {
  app_id: string;
  version_id: string;
  created_at: string | null;
}

/** How many apps' versions are read at once when looking for open uploads. */
const UPLOAD_SCAN_CONCURRENCY = 4;
/** The largest page the catalog serves. */
const APP_PAGE_LIMIT = 100;

/**
 * Every app of the caller (scope mine), all pages. No version_state filter: the platform matches it
 * against an app's newest version only, which would hide an open upload behind a newer version.
 */
async function ownAppIds(svc: HostedApplicationService): Promise<string[]> {
  const ids: string[] = [];
  let cursor: string | undefined;
  do {
    const page = await svc.listApplications({ scope: 'mine', limit: APP_PAGE_LIMIT, ...(cursor ? { cursor } : {}) });
    ids.push(...page.items.map((a) => a.id));
    cursor = page.next_cursor ?? undefined;
  } while (cursor);
  return ids;
}

/** The versions of one app still in the upload state, all pages, newest first. */
async function appUploads(svc: HostedApplicationService, appId: string): Promise<OpenUpload[]> {
  return (await allVersions(svc, appId))
    .filter((v) => v.validation_state === 'uploading')
    .map((v) => ({ app_id: appId, version_id: v.id, created_at: v.created_at ?? null }));
}

/** `fn` over `items`, at most `limit` at a time; results in the order of `items`. */
async function mapWithConcurrency<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * Uploads that are still open (version state `uploading`). Without an app id these are the uploads on
 * the caller's own apps, found by reading the versions of every one of them, a few apps at a time (the
 * platform has no route across apps); with one, that app's.
 */
export async function listOpenUploads(client: CodeMieClient, appId?: string): Promise<OpenUpload[]> {
  const svc = client.hostedApplications;
  const appIds = appId ? [appId] : await ownAppIds(svc);
  const perApp = await mapWithConcurrency(appIds, UPLOAD_SCAN_CONCURRENCY, (id) => appUploads(svc, id));
  return perApp.flat();
}

/**
 * Whether the caller created the app. Undefined when either lookup fails, so
 * the refusal text falls back to its plain wording.
 */
export async function callerCreatedApp(client: CodeMieClient, appId: string): Promise<boolean | undefined> {
  try {
    const [app, me] = await Promise.all([client.hostedApplications.getApplication(appId), getUserProfile(client)]);
    const creator = app.created_by?.id;
    if (!creator || !me.user_id) return undefined;
    return creator === me.user_id;
  } catch {
    return undefined;
  }
}

/** Refusal context for an error on an app; looks up the creator only for the upload limit. */
export async function hostedErrorContext(
  client: CodeMieClient,
  appId: string,
  error: unknown,
): Promise<{ appId: string; callerCreatedApp?: boolean }> {
  const ctx: { appId: string; callerCreatedApp?: boolean } = { appId };
  if ((error as { code?: unknown } | null)?.code === 'UPLOAD_CONCURRENCY_LIMIT') {
    const created = await callerCreatedApp(client, appId);
    if (created !== undefined) ctx.callerCreatedApp = created;
  }
  return ctx;
}
