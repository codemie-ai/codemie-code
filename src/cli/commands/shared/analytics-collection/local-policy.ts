/**
 * The hooks' decisions under the local folder: no sign-in, no evidence stamp, no project; a session is gathered when
 * the team lead's `--include-external` admits this platform, and never once it fired a hook in a folder the
 * developer's filters leave out.
 */
import { getCopilotConnectorsConfigPath } from '@/agents/core/copilot-connector-scope.js';
import type { CollectionPolicy } from '@/agents/core/types.js';
import {
  isSessionExcluded,
  markSessionExcluded,
} from '@/agents/core/analytics-exclusion-mark.js';
import { leadAdmits } from '../../analytics/sync/policy.js';

export class LocalPolicy implements CollectionPolicy {
  /** `admits` — the lead's rule, read at each hook; settings that do not load admit nothing. */
  constructor(private readonly admits: () => Promise<boolean> = leadAdmits) {}

  /** The adapter's own gate is never run: a stop writes nothing and starts no daemon. */
  async admit(
    sessionId: string | undefined,
    _gate: () => Promise<'continue' | 'stop' | 'retry-after-proxy-start'>
  ): Promise<'continue' | 'stop'> {
    if (await isSessionExcluded(sessionId)) return 'stop';
    return (await this.admits()) ? 'continue' : 'stop';
  }

  /** No evidence inputs: nothing is stamped, held for an owner or checked against a record. */
  async evidenceInputs<T>(_build: () => Promise<T>): Promise<T | undefined> {
    return undefined;
  }

  /** No sign-in: the adapter's "ok" answer. */
  async authorize<T>(_check: () => Promise<T>, allowed: T): Promise<T> {
    return allowed;
  }

  /**
   * Marks the session excluded only when the developer's filters left it out, then runs the adapter's own step — that
   * step runs even when the mark cannot be written, and the mark's error still rejects after it.
   */
  async onUntracked(sessionId: string | undefined, byFilter: boolean, stopMarker: () => Promise<void>): Promise<void> {
    try {
      if (byFilter) await markSessionExcluded(sessionId);
    } finally {
      await stopMarker();
    }
  }

  /** Names the install line the team lead shared, the one that set the local folder up. */
  scopeCorruptReason(): string {
    return `connector scope configuration is corrupt; fix or delete ${getCopilotConnectorsConfigPath()} and run the \`codemie analytics sync install\` line your team lead shared`;
  }

  /** No event of the local folder names a project: the working folder's config and the pin are not asked. */
  eventProject(): string {
    return '';
  }

  /** An enforced event whose batch the local intake did not take goes on, the event dropped: no sign-in to protect. */
  onBatchNotTaken(): 'block' | 'pass' {
    return 'pass';
  }
}
