import { createHash } from 'node:crypto';
import { keyedDigest } from '@/agents/core/analytics-event-key.js';
import { canonicalJson } from '@/utils/canonical-json.js';
import { priceMetaDiscriminator, type PriceMeta } from '@/utils/price-meta.js';

export { resetEventKeyCache } from '@/agents/core/analytics-event-key.js';

/**
 * Deterministic `event_id` templates for the Claude Code adapter.
 *
 * The id is the backend's dedup key (`day + hash(type + session + event_id)`, first record wins),
 * so a record that can be sent again with *newer values* must get a new id, while an exact resend
 * must keep the old one. Templates therefore use a natural key only for records whose content is
 * immutable for that key (`agent.git.snapshot`'s head, the summary's phase + end time, the
 * compaction boundary, a floor decision's occurrence, the session's floor CLI state). Records that grow between passes — `agent.usage.request` (more tokens as
 * the request streams), `agent.subagent.usage` (cumulative usage as the agent file grows) — include
 * their content in the id instead, so the backend stores the updated row and can max()/latest it.
 * Everything else (`agent.session.env`, native hook events) falls back to `contentKey(payload +
 * resolved timestamp)`: a repeated identical env snapshot becomes a new row, which is harmless
 * because the backend keeps the latest value by timestamp, while A → B → A is no longer dropped.
 */
type EventRecord = Record<string, unknown>;

type EventIdTemplate = (payload: EventRecord, reduced: boolean) => string | null;

const str = (value: unknown): string => (typeof value === 'string' ? value : '');

/** `null` when a required part is missing, so the content-hash fallback applies. */
function keyed(prefix: string, ...parts: string[]): string | null {
  return parts.every((part) => part.length > 0) ? [prefix, ...parts].join(':') : null;
}

/**
 * The content-addressed discriminator: SHA-256 (hex) of {@link canonicalJson}, or with `reduced` an
 * HMAC-SHA256 under the local key, so a reduced event's id cannot confirm a guessed prompt.
 */
function contentKey(value: unknown, reduced = false): string {
  const canonical = canonicalJson(value);
  return reduced
    ? keyedDigest(canonical)
    : createHash('sha256').update(canonical).digest('hex');
}

/** The summary id's meta part: `[]` without a `price_meta` object, else its discriminator. */
function priceMetaPart(value: unknown): string[] {
  if (!value || typeof value !== 'object' || !('models' in value)) {
    return [];
  }
  return [priceMetaDiscriminator(value as PriceMeta)];
}

const EVENT_ID_TEMPLATES: Record<string, EventIdTemplate> = {
  'agent.git.snapshot': (payload) => keyed('git-snapshot', str(payload['git_head_end'])),
  // These two are cumulative: a later pass re-sends them with more tokens/usage, and the backend
  // must store the newer row (it groups by request id / takes the latest subagent row).
  'agent.usage.request': (payload, reduced) => contentKey(payload, reduced),
  'agent.subagent.usage': (payload, reduced) => contentKey(payload, reduced),
  // A summary re-sent with a changed `price_meta` must be stored again, so its meta key joins the
  // natural key; without a meta the id is unchanged.
  'agent.session.summary': (payload) =>
    keyed(
      'summary',
      payload['is_final'] === true ? 'final' : 'incremental',
      str(payload['timestamp']) || str(payload['started_at']),
      ...priceMetaPart(payload['price_meta'])
    ),
  'agent.session.compact.done': (payload) => keyed('compact-done', str(payload['timestamp'])),
  // One record per floor decision. A decision of a named start of the floor is keyed by that start and its
  // place in it, so a record re-sent by a sibling hook or after a lost cursor is the same row, and a later
  // start's decision never takes an earlier one's id; a floor that names no start is keyed by the occurrence.
  'agent.floor.decision': (payload) => {
    const kind = str(payload['floor_kind']);
    const outcome = str(payload['floor_outcome']);
    const start = str(payload['floor_start']);
    if (start && typeof payload['floor_seq'] === 'number') {
      return keyed('floor', start, kind, outcome, String(payload['floor_seq']));
    }
    return keyed('floor', kind, outcome, typeof payload['occurrence'] === 'number' ? String(payload['occurrence']) : '');
  },
  // The MR/PR CLI state is reported once per session: the first record wins.
  'agent.floor.cli': () => 'cli',
};

/**
 * The Claude `event_id` for `event`: `<type>:<session_id>:<discriminator>`. Synthetic records
 * with an immutable natural key use their template; everything else (env snapshots, native hook
 * events, unknown types, a template whose key is missing) hashes its canonical payload plus the
 * resolved timestamp.
 */
export function buildClaudeEventId(
  event: EventRecord,
  payload: EventRecord,
  timestamp: string,
  options: { reduced: boolean } = { reduced: false }
): string {
  const type = str(event['type']);
  const discriminator =
    EVENT_ID_TEMPLATES[type]?.(payload, options.reduced) ?? contentKey({ ...payload, timestamp }, options.reduced);
  return `${type}:${str(event['session_id'])}:${discriminator}`;
}
