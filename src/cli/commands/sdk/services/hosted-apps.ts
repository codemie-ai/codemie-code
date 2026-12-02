import type {
  CodeMieClient,
  HostedApplication,
  HostedApplicationCapabilities,
  HostedApplicationListParams,
  HostedApplicationValidationReport,
  HostedApplicationVersion,
} from 'codemie-sdk';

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

export async function listHostedApps(
  client: CodeMieClient,
  params: HostedApplicationListParams,
): Promise<{ items: HostedAppRow[]; next_cursor: string | null }> {
  const res = await client.hostedApplications.listApplications(params);
  return { items: res.items.map(toAppRow), next_cursor: res.next_cursor ?? null };
}

export async function getAppDetails(
  client: CodeMieClient,
  appId: string,
  versionId?: string,
): Promise<HostedAppDetails> {
  const svc = client.hostedApplications;
  const [app, versions, caps] = await Promise.all([
    svc.getApplication(appId),
    svc.listVersions(appId),
    svc.capabilities(),
  ]);
  const details: HostedAppDetails = {
    app,
    etag: app.etag ?? null,
    versions: versions.items,
    link: appLink(caps, appId),
  };
  if (versionId) {
    details.validation = await svc.getVersionValidation(appId, versionId, undefined);
  }
  return details;
}
