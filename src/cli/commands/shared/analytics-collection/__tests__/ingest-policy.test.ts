/**
 * The ingest collection's hook policy: no sign-in, no evidence stamp yet, a session is gathered only when the record
 * names a project; the adapter's own gate (which would ask the evidence store about a resumed session) never runs.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { IngestPolicy } from '../ingest-policy.js';
import { writeIngestDestination } from '../stored-destination.js';
import { logger } from '@/utils/logger.js';
import { RECEIVER_OWNER_HASH, apiIdentity } from '@/agents/core/evidence/api-identity.js';

let home: string;
const gate = vi.fn(async (): Promise<'continue' | 'stop' | 'retry-after-proxy-start'> => 'stop');

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'ingest-policy-'));
  vi.stubEnv('CODEMIE_HOME', home);
  gate.mockClear();
});

afterEach(async () => {
  await logger.close();
  vi.unstubAllEnvs();
  await rm(home, { recursive: true, force: true });
});

describe('IngestPolicy.admit', () => {
  it('continues an unrecorded session id when the record names a project, never running the adapter gate', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', project: 'proj', receiverAssignsOwner: true });
    await expect(new IngestPolicy().admit('sid-with-no-evidence', gate)).resolves.toBe('continue');
    expect(gate).not.toHaveBeenCalled();
  });

  it('stops when the receiver does not assign the owner, though a project is named: nothing is sent', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', project: 'proj', receiverAssignsOwner: false });
    await expect(new IngestPolicy().admit('sid-1', gate)).resolves.toBe('stop');
  });

  it('stops when the record has no project', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', receiverAssignsOwner: true });
    await expect(new IngestPolicy().admit('sid-1', gate)).resolves.toBe('stop');
    expect(gate).not.toHaveBeenCalled();
  });

  it('stops when the record is gone', async () => {
    await expect(new IngestPolicy().admit('sid-1', gate)).resolves.toBe('stop');
  });
});

describe('IngestPolicy steps', () => {
  it('authorize answers allowed without running the check', async () => {
    const check = vi.fn(async () => 'blocked');
    await expect(new IngestPolicy().authorize(check, 'ok')).resolves.toBe('ok');
    expect(check).not.toHaveBeenCalled();
  });

  it('onBatchNotTaken passes, so a down daemon exits 0', () => {
    expect(new IngestPolicy().onBatchNotTaken()).toBe('pass');
  });

  it('is not always tracked: the allowlist and the preferences apply', () => {
    expect(new IngestPolicy().alwaysTracked()).toBe(false);
  });

  it('evidenceInputs returns undefined without building', async () => {
    const build = vi.fn(async () => 1);
    await expect(new IngestPolicy().evidenceInputs(build)).resolves.toBeUndefined();
    expect(build).not.toHaveBeenCalled();
  });

  it('onUntracked runs the adapter step and writes no exclusion mark', async () => {
    const stop = vi.fn(async () => {});
    await new IngestPolicy().onUntracked('sid', true, stop);
    expect(stop).toHaveBeenCalledTimes(1);
  });
});

describe('IngestPolicy.evidenceInputs', () => {
  const build = async () => ({ routing: { routed: true, routing_proof: 'proven' as const } });

  it('adds the ingest identity when the receiver assigns the owner', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', project: 'proj', receiverAssignsOwner: true });
    const inputs = await new IngestPolicy().evidenceInputs(build);
    expect(inputs).toEqual({
      ...(await build()),
      ingestIdentity: { api_identity: apiIdentity('https://ingest.example.com/api'), owner_hash: RECEIVER_OWNER_HASH },
    });
  });

  it('is undefined when the receiver does not assign the owner, and never builds', async () => {
    await writeIngestDestination({ ingestUrl: 'https://ingest.example.com/api', project: 'proj', receiverAssignsOwner: false });
    const spy = vi.fn(build);
    await expect(new IngestPolicy().evidenceInputs(spy)).resolves.toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });

  it('is undefined when the record is gone', async () => {
    await expect(new IngestPolicy().evidenceInputs(build)).resolves.toBeUndefined();
  });
});
