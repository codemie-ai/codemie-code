/**
 * Shared fixtures of the deploy tests: what the fake hosted service answers, and a runner that parses
 * `hosted-apps deploy` with a mocked `process.exit` that throws {@link ExitError}.
 */

import { createHash } from 'node:crypto';
import type { Command } from 'commander';
import { HostedAppError } from 'codemie-sdk';

/** Thrown by the mocked `process.exit`, so a test sees the exit code. */
export class ExitError extends Error {
  readonly code: number | undefined;

  constructor(code: number | undefined) {
    super(`exit ${code}`);
    this.code = code;
  }
}

export interface DeployRun {
  stdout: string;
  stderr: string;
  exit?: number;
}

/** Parse `deploy <args>` on `group`; `out` and `err` are the lines the spied console wrote. */
export async function runDeploy(group: Command, out: string[], err: string[], args: string[]): Promise<DeployRun> {
  let exit: number | undefined;
  try {
    await group.parseAsync(['deploy', ...args], { from: 'user' });
  } catch (e) {
    if (e instanceof ExitError) exit = e.code;
    else throw e;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), exit };
}

/** A version in `state`, as the SDK returns it. */
export function version(state: string): Record<string, unknown> {
  return {
    id: 'v1',
    sequence: 1,
    validation_state: state,
    can_preview: state === 'accepted',
    can_activate: state === 'accepted',
    requested_configuration: {},
  };
}

/** A validation report, failed unless `overrides` says otherwise. */
export function report(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { state: 'failed', roots: [], entries: [], warnings: [], errors: [], file_count: 0, expanded_bytes: 0, ...overrides };
}

/** What `waitForValidation` returns for each settled state, as the SDK builds it. */
export const SETTLED: Record<string, () => unknown> = {
  accepted: () => ({ version: version('accepted') }),
  failed: () => ({
    version: version('failed'),
    report: report({ errors: [{ code: 'ZIP_INVALID', message: 'The archive could not be read' }], error_code: 'ZIP_INVALID' }),
  }),
  rejected: () => ({
    version: version('rejected'),
    report: report({ state: 'rejected', errors: [{ code: 'BLOCKED_FILE', message: 'The upload holds a blocked file' }] }),
  }),
  canceled: () => ({ version: version('canceled') }),
  awaiting_configuration: () => ({
    version: version('awaiting_configuration'),
    report: report({ state: 'awaiting_configuration', roots: ['dist', 'site'], entries: ['index.html', 'home.html'] }),
  }),
};

export const ARTIFACT = Buffer.from('<p>hello</p>');
export const SHA = createHash('sha256').update(ARTIFACT).digest('hex');

/** The start answer of version v1. */
export const STARTED = {
  version_id: 'v1',
  sequence: 1,
  upload_id: 'up-1',
  generation: 3,
  upload_etag: 'ue-start',
  version_etag: 've-start',
  app_etag: 'ae-1',
  limits: {},
};

/** The transfer receipt of {@link ARTIFACT}. */
export const RECEIPT = {
  upload_id: 'up-1',
  generation: 3,
  state: 'stored',
  received_bytes: ARTIFACT.length,
  sha256: SHA,
  upload_etag: 'ue-receipt',
  version_etag: 've-receipt',
};

/** The SDK's shape of a request that got no HTTP answer. */
export function networkFailure(key?: string): HostedAppError {
  return new HostedAppError('read ECONNRESET', { statusCode: 500, idempotencyKey: key });
}
