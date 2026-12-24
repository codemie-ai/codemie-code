/**
 * The hooks' decisions under the ingest collection: no sign-in, an evidence stamp only when the receiver assigns the
 * owner (keyed by the ingest identity, never a login), and a session is gathered only
 * when the background record names a project. The allowlist and the developer's enabled/excluded preferences apply as
 * for any hook (the policy is not always-tracked). The adapter's own gate is never run: it would ask the evidence
 * store about a resumed session this machine never recorded.
 */
import type { CollectionPolicy } from '@/agents/core/types.js';
import { RECEIVER_OWNER_HASH, apiIdentity } from '@/agents/core/evidence/api-identity.js';
import { readBackgroundChoice } from './stored-destination.js';

/**
 * The project the ingest record names; `undefined` when it names none, the record is not an ingest one or the receiver
 * does not assign the owner (no owner exists, so nothing is gathered).
 */
async function recordedProject(): Promise<string | undefined> {
  const choice = await readBackgroundChoice();
  return choice.kind === 'ingest' && choice.value.receiverAssignsOwner ? choice.value.project : undefined;
}

export class IngestPolicy implements CollectionPolicy {
  /** `project` — the record's project, read at each hook. */
  constructor(private readonly project: () => Promise<string | undefined> = recordedProject) {}

  async admit(
    _sessionId: string | undefined,
    _gate: () => Promise<'continue' | 'stop' | 'retry-after-proxy-start'>
  ): Promise<'continue' | 'stop'> {
    return (await this.project()) === undefined ? 'stop' : 'continue';
  }

  /**
   * The built inputs carrying the ingest identity (the receiver's owner on the ingest URL) when the record says the
   * receiver assigns the owner; `undefined` otherwise: no owner exists, so nothing is stamped and nothing is sent.
   */
  async evidenceInputs<T>(build: () => Promise<T>): Promise<T | undefined> {
    const choice = await readBackgroundChoice();
    if (choice.kind !== 'ingest' || !choice.value.receiverAssignsOwner) return undefined;
    const ingestIdentity = { api_identity: apiIdentity(choice.value.ingestUrl), owner_hash: RECEIVER_OWNER_HASH };
    return Object.assign({}, await build(), { ingestIdentity });
  }

  /** No sign-in: the adapter's "ok" answer. */
  async authorize<T>(_check: () => Promise<T>, allowed: T): Promise<T> {
    return allowed;
  }

  async onUntracked(_sessionId: string | undefined, _byFilter: boolean, stopMarker: () => Promise<void>): Promise<void> {
    return stopMarker();
  }

  scopeCorruptReason(): string {
    return 'connector scope configuration is corrupt; repair it and run `codemie proxy connect --claude-otlp --credential-less` again';
  }

  alwaysTracked(): boolean {
    return false;
  }

  /** An enforced event whose batch the intake did not take goes on, the event dropped: no sign-in to protect. */
  onBatchNotTaken(): 'block' | 'pass' {
    return 'pass';
  }
}
