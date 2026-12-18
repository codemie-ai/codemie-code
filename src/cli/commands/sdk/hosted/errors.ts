import chalk from 'chalk';
import {
  AccountNotSupportedError,
  ApiError,
  AuthenticationRequiredError,
  FeatureDisabledError,
  NoLiveVersionError,
  NotManagerError,
  RevisionConflictError,
  UnsupportedArtifactError,
  UploadTooLargeError,
  VersionNotDownloadableError,
} from 'codemie-sdk';
import { SIGN_IN_MESSAGE, handleSdkError, outputJson } from '@/cli/commands/sdk/utils/cli-utils.js';
import { MANAGERS_ONLY } from '@/cli/commands/sdk/services/hosted-apps.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';

export interface HostedRefusalContext {
  appId?: string;
  /** False when the caller is known not to be the creator of the app. */
  callerCreatedApp?: boolean;
}

const CMD = 'codemie sdk hosted-apps';
const NOT_DOWNLOADABLE_MESSAGE = 'This version cannot be downloaded: it has no stored artifact (VERSION_NOT_DOWNLOADABLE).';
const NO_LIVE_VERSION_MESSAGE =
  'This app has no live version yet. Pass a version id to download a specific version (NO_LIVE_VERSION).';

function platformCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' ? code : undefined;
}

function uploadLimitMessage(ctx: HostedRefusalContext): string {
  if (ctx.callerCreatedApp === false) {
    const app = ctx.appId ? ` --app ${ctx.appId}` : ' --app <id>';
    return `Too many uploads are open for this app. The limit belongs to the app's creator. See the open uploads with "${CMD} uploads${app}".`;
  }
  return `Too many uploads are open. See them with "${CMD} uploads" and cancel one, then try again.`;
}

/**
 * Map a hosted-app refusal to one plain sentence, or null when the error is
 * not a hosted-only refusal. Never includes the idempotency key.
 */
export function describeHostedRefusal(error: unknown, ctx: HostedRefusalContext = {}): string | null {
  // Subclasses of HostedAppNotFoundError first.
  if (error instanceof NotManagerError) {
    return MANAGERS_ONLY;
  }
  if (error instanceof VersionNotDownloadableError) {
    return NOT_DOWNLOADABLE_MESSAGE;
  }
  if (error instanceof NoLiveVersionError) {
    return NO_LIVE_VERSION_MESSAGE;
  }
  if (error instanceof FeatureDisabledError) {
    return 'Hosted apps are turned off for this CodeMie instance.';
  }
  if (error instanceof AccountNotSupportedError) {
    return 'Hosted apps are not available for an external account. Sign in with a CodeMie account.';
  }
  if (error instanceof AuthenticationRequiredError) {
    return SIGN_IN_MESSAGE;
  }
  if (error instanceof RevisionConflictError) {
    const get = ctx.appId ? `${CMD} get ${ctx.appId}` : `${CMD} get <id>`;
    return `The app changed since you last read it. Re-read it with "${get}" and try again.`;
  }
  if (error instanceof UploadTooLargeError || error instanceof UnsupportedArtifactError) {
    return error.message;
  }

  switch (platformCode(error)) {
    case 'VALIDATION_CONCURRENCY_LIMIT':
      return 'Too many checks are running. Please wait for a running check to finish, then try again.';
    case 'UPLOAD_CONCURRENCY_LIMIT':
      return uploadLimitMessage(ctx);
    case 'NO_LIVE_VERSION':
      return NO_LIVE_VERSION_MESSAGE;
    case 'VERSION_NOT_DOWNLOADABLE':
      return NOT_DOWNLOADABLE_MESSAGE;
    case 'ORIGINAL_MISSING':
      return 'The stored original of this version is missing on the server (ORIGINAL_MISSING). Download another version, or ask your CodeMie administrator.';
    case 'DOWNLOADS_BUSY':
      return 'The server is busy with other downloads (DOWNLOADS_BUSY). Try again later.';
    case 'QUOTA_EXCEEDED':
      return 'This upload would go over the storage quota. Delete an old version or app, then try again.';
    case 'VERSION_LIMIT':
      return 'This app reached its version limit. Delete an old version, then try again.';
    // CodeMie Code's writes carry the marker a supporting server accepts; a server from before that
    // support refuses every one of them this way, so "no access" would point the user the wrong way.
    case 'CSRF_REJECTED':
      return (
        'This CodeMie server refuses hosted-app changes from CodeMie Code (CSRF_REJECTED). It probably runs a ' +
        'version from before CodeMie Code support: ask your CodeMie administrator to update it, or make the change in the CodeMie web UI.'
      );
    default:
      break;
  }

  if (error instanceof ApiError) {
    if (error.statusCode === 401) return SIGN_IN_MESSAGE;
    if (error.statusCode === 403) return 'You have no access to this app or action.';
  }
  return null;
}

/**
 * Print a mapped hosted refusal in red and exit 1; otherwise delegate to handleSdkError. With `json`, one
 * `{ status: "error", error }` document with the same text goes to stdout first.
 */
export function handleHostedError(
  error: unknown,
  operation: string,
  ctx: HostedRefusalContext = {},
  json = false,
): never {
  const message = describeHostedRefusal(error, ctx);
  if (message === null) {
    return handleSdkError(error, operation, { json });
  }
  const name = error instanceof Error ? error.constructor.name : typeof error;
  logger.debug('Hosted refusal', ...sanitizeLogArgs({ operation, name, code: platformCode(error) }));
  if (json) outputJson({ status: 'error', error: message });
  console.error(chalk.red(message));
  return process.exit(1);
}
