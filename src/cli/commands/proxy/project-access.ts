/** The check, before anything is saved, that the signed-in account of a background destination holds its project. */
import { authMaterial } from '@/providers/plugins/sso/auth/index.js';
import { CodeMieUserInfoError, fetchCodeMieUserInfo, projectMembership } from '@/providers/core/codemie-auth-helpers.js';
import type { SSOAuth } from '@/providers/plugins/sso/auth/types.js';
import { ConfigurationError } from '@/utils/errors.js';
import { renderHint } from '@/utils/hint.js';
import { logger } from '@/utils/logger.js';
import { sanitizeLogArgs } from '@/utils/security.js';
import { sanitizeDisplayText } from '@/utils/project-binding.js';
import type { DestinationValue } from './connect-destination.js';
import { printPlainNotice } from './session-analytics-notice.js';

/** Short limits, and a redirect (to the sign-in page) answered as a refused login rather than followed. */
const ACCESS_CHECK_OPTIONS = { timeout: 5000, maxRetries: 0, followRedirects: false };

/** A 401, a 403 or a redirect: the login is expired or refused. */
function isRefusedLogin(error: unknown): boolean {
  if (!(error instanceof CodeMieUserInfoError) || error.statusCode === undefined) return false;
  return error.statusCode === 401 || error.statusCode === 403 || (error.statusCode >= 300 && error.statusCode < 400);
}

/**
 * Whether a failed user-info request is exactly a user record that holds no project lists, as a deployed backend may
 * send: connect goes on with a notice. Any other failure — the network, a timeout, a status that is not 2xx, a body
 * that is not JSON or not a user record (`CodeMieUserInfoError`) — is a request that failed and stops connect.
 */
function isAnswerWithoutProjectLists(error: unknown): boolean {
  return error instanceof ConfigurationError && !(error instanceof CodeMieUserInfoError);
}

/**
 * Whether the signed-in account of `destination` holds its project, before anything is saved. A project the account
 * does not hold, or a refused login (401, 403, a redirect to the sign-in page), stops connect with how to fix it; a
 * request that fails (the network, a timeout, an answer that is not the user's record) stops it with one line; an
 * answer without the project arrays goes on with one stderr line that access was not checked.
 */
export async function checkProjectAccess(destination: DestinationValue, credentials: SSOAuth): Promise<void> {
  const project = sanitizeDisplayText(destination.project);
  const owner = sanitizeDisplayText(destination.owner);
  const loginUrl = sanitizeDisplayText(destination.loginUrl);
  let membership: ReturnType<typeof projectMembership>;
  try {
    const userInfo = await fetchCodeMieUserInfo(credentials.apiUrl, authMaterial(credentials), ACCESS_CHECK_OPTIONS);
    membership = projectMembership(userInfo, destination.project);
  } catch (error) {
    if (isRefusedLogin(error)) {
      throw new ConfigurationError(
        `The login ${owner} at ${loginUrl} was refused, so access to project ${project} cannot be checked. Nothing was saved.\n` +
        renderHint({ reason: 'Sign in again', command: `codemie profile login --url ${loginUrl}` })
      );
    }
    logger.debug(
      '[connect] project access check failed',
      ...sanitizeLogArgs({ error: error instanceof Error ? error.message : String(error) })
    );
    if (!isAnswerWithoutProjectLists(error)) {
      throw new ConfigurationError(`Project access could not be checked: the projects of ${owner} could not be fetched. Nothing was saved.`);
    }
    membership = 'unknown';
  }
  if (membership === 'not_member') {
    throw new ConfigurationError(
      `The account ${owner} signed in at ${loginUrl} does not hold project ${project}, so background sessions cannot be reported there. Nothing was saved.\n` +
      renderHint({ reason: 'Choose a project this account holds', command: 'codemie setup' })
    );
  }
  if (membership === 'unknown') {
    printPlainNotice(`Project access was not checked: the projects of ${owner} could not be fetched; project ${project} is used as configured.`);
  }
}
