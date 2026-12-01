/**
 * The analytics delivery sections of `proxy doctor`: the verdict with its fix hint, then the facts behind it —
 * unsent data, the next retry of a failing send and the newest recorded drop with its remedy.
 */
import { renderHint } from '@/utils/hint.js';
import type { LatestDrop } from '@/providers/plugins/sso/proxy/plugins/otlp-spool/delivery-summary.js';
import type { AnalyticsHealthReply } from '@/providers/plugins/sso/proxy/plugins/types.js';
import type { DaemonState } from '../daemon-manager.js';
import { collectDeliveryHealth, DELIVERY_REASONS, unknownHint, type DeliveryHealth } from '../delivery-health.js';
import { DOCTOR_COMMAND, type Sections } from './sections.js';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(2)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

/**
 * A time in the user's time zone as `YYYY-MM-DD HH:mm:ss +HH:MM` (the offset in force at that moment); a time read
 * from a status file outside the date range is printed as stored, not thrown on.
 */
function formatTime(ms: number): string {
  const at = new Date(ms);
  if (Number.isNaN(at.getTime())) return String(ms);
  const pad = (n: number, width = 2): string => String(n).padStart(width, '0');
  const offsetMinutes = -at.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? '-' : '+';
  const offset = `${sign}${pad(Math.trunc(Math.abs(offsetMinutes) / 60))}:${pad(Math.trunc(Math.abs(offsetMinutes) % 60))}`;
  const date = `${pad(at.getFullYear(), 4)}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
  const time = `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`;
  return `${date} ${time} ${offset}`;
}

/** A session hold reason a user can act on: what is held and the command that releases it. */
export interface HoldReasonEntry {
  text: string;
  /** The command that releases the hold; absent when nothing the user can run on this machine releases it. */
  fix?: string;
}

/**
 * Hold reasons the user is told about in plain words, keyed by the session hold reason; a held reason missing here is
 * listed as `On hold` with its raw name and size. An entry without `fix` prints no `Fix` line.
 */
export const HOLD_REASONS: Record<string, HoldReasonEntry> = {
  // Held on this computer until the session's project record appears; deleted at the retention bound. No generic command
  // releases it: a record stamped under another profile is released by the `--profile` restart in the verdict hint.
  stamp_pending: {
    text: 'sessions not yet linked to a CodeMie project; they are deleted at the next drop time',
  },
  work_consent_required: {
    text: 'personal Claude subscription sessions need work consent',
    fix: 'codemie proxy analytics consent grant, then codemie proxy analytics resend (run in this repository, or add --all to grant for every repository)',
  },
};

/** The indent of a hint under its line in `HealthCheckFormatter.printDetail`; the hint mechanism carries one line only. */
const HOLD_LINE_INDENT = '      ';

/** A future time in the user's time zone; `due now` once it has come, because the daemon acts on its next tick and a past date would mislead. */
function formatDue(at: number): string {
  return at <= Date.now() ? 'due now' : formatTime(at);
}

/**
 * An amount that could not be read is `unknown`, never `none`. The part held in sessions not sent for now is named after
 * it, followed by an `On hold` / `Fix` pair for each held reason that has a remedy, indented like a hint.
 */
function unsentDataMessage(
  pendingBytes: number | undefined,
  heldBytes?: number,
  heldByReason?: Record<string, number>,
  nextDropByReason?: Record<string, number>
): string {
  if (pendingBytes === undefined) return 'Unsent data: unknown';
  if (pendingBytes <= 0) return 'Unsent data: none';
  const held = heldBytes ? `, ${formatBytes(heldBytes)} of it on hold` : '';
  const heldReasons = Object.entries(heldByReason ?? {}).filter(([, bytes]) => bytes > 0);
  const remedied = Object.entries(HOLD_REASONS)
    .filter(([reason]) => heldReasons.some(([held]) => held === reason))
    .flatMap(([reason, entry]) => {
      const at = nextDropByReason?.[reason];
      return [
        `${HOLD_LINE_INDENT}On hold: ${entry.text}${at === undefined ? '' : ` (next drop ${formatDue(at)})`}`,
        ...(entry.fix ? [`${HOLD_LINE_INDENT}Fix: ${entry.fix}`] : []),
      ];
    });
  const unexplained = heldReasons
    .filter(([reason]) => !(reason in HOLD_REASONS))
    .map(([reason, bytes]) => {
      const at = nextDropByReason?.[reason];
      const detail = [formatBytes(bytes), ...(at === undefined ? [] : [`next drop ${formatDue(at)}`])].join(', ');
      return `${HOLD_LINE_INDENT}On hold: ${reason.replace(/_/g, ' ')} (${detail})`;
    });
  const blocks = [...remedied, ...unexplained];
  return [`Unsent data: ${formatBytes(pendingBytes)} (all sessions on this machine)${held}`, ...blocks].join('\n');
}

/** The error code of a failed send; no HTTP response at all reads as the backend being unreachable. */
function describeError(detail: string): string {
  return detail === 'request_error' ? 'backend unreachable' : detail;
}

function dropHint(reason: string): string | undefined {
  if (reason === 'no_project') {
    return renderHint({ reason: 'sessions without a CodeMie project are not sent; set one for the folder', command: 'codemie setup' });
  }
  if (reason === 'project_conflict_discard') {
    return renderHint({ reason: 'the session used folders that belong to different CodeMie projects; part of its data was not sent' });
  }
  return undefined;
}

function dropSection(drop: LatestDrop): Sections[number] {
  const where = drop.stream ? `${drop.stream}, ` : '';
  const hint = dropHint(drop.reason);
  return {
    id: 'delivery',
    status: 'info',
    message: `Last dropped: ${drop.reason} (${where}${formatTime(drop.at)})`,
    ...(hint !== undefined && { hint }),
  };
}

/** The facts under the verdict: unsent data, the next retry and its error, the newest drop. */
function deliveryDetails(health: DeliveryHealth): Sections {
  const details: Sections = [];
  if (!health.incomplete) {
    details.push({ id: 'delivery', status: 'info', message: unsentDataMessage(health.pendingBytes, health.heldBytes, health.heldByReason, health.nextDropByReason) });
  }
  if (health.sendFailure) {
    const { nextAt, detail } = health.sendFailure;
    details.push({ id: 'delivery', status: 'info', message: `Next retry: ${formatDue(nextAt)}${detail ? ` (${describeError(detail)})` : ''}` });
  }
  if (health.latestDrop) details.push(dropSection(health.latestDrop));
  return details;
}

function verdict(health: DeliveryHealth): Sections[number] {
  if (health.status === 'healthy') {
    return { id: 'delivery', status: 'ok', message: 'Analytics delivery: healthy' };
  }
  if (health.status === 'unhealthy') {
    const entry = health.reason ? DELIVERY_REASONS[health.reason] : undefined;
    const command = health.fixCommand ?? entry?.command;
    return {
      id: 'delivery',
      // Severity follows the reason, not whether a profile-specific fix was found: a reason with a static command
      // (`identity_mismatch`, sign-in problems) blocks all delivery until the user acts, so it is an error. One
      // without (`session_unmatched`, `send_failed`, classification stalls) is a wait that may still resolve and is
      // a warning even when `fixCommand` names a restart.
      status: entry?.command ? 'error' : 'warn',
      message: `Analytics delivery: unhealthy${entry ? ` (${entry.label})` : ''}`,
      // Without a local fix the state usually clears on CodeMie's side: the hint is to check again. Unmatched sessions
      // are the exception: they wait on this computer and are deleted at the retention bound, so waiting does not help.
      hint: command
        ? renderHint({ reason: entry?.label ?? '', command })
        : health.reason === 'session_unmatched'
          ? renderHint({ reason: 'these sessions are held on this computer, not by CodeMie, and are deleted at the next drop time if they are not linked to a project; waiting does not release them' })
          : renderHint({ reason: 'it clears once CodeMie accepts the data; check again later', command: DOCTOR_COMMAND }),
    };
  }
  return { id: 'delivery', status: 'info', message: `Analytics delivery: unknown (${unknownHint(health)})` };
}

export async function deliverySections(state: DaemonState, reply: AnalyticsHealthReply | undefined): Promise<Sections> {
  const health = await collectDeliveryHealth(state, reply);
  return [verdict(health), ...deliveryDetails(health)];
}
