/**
 * What `codemie analytics sync run` delivers, written directly, so a delivery test runs with no daemon and no wait:
 * the sessions of the local folder as the daemon stores them in `analytics/sessions/`, and a session record of a
 * CodeMie launcher, which the JSON report counts.
 */
import { createHash } from 'crypto';
import { mkdirSync, readFileSync, utimesSync, writeFileSync } from 'fs';
import { join, resolve } from 'path';

type Stream = 'hooks' | 'otel_logs' | 'otel_metrics' | 'otel_traces';

const attribute = (key: string, value: string) => ({ key, value: { stringValue: value } });

/** The `codemie.line_id` the daemon gives a line when it moves it: `<file>:<first 32 hex of the line's SHA-256>`. */
export function lineIdOf(fileName: string, line: string): string {
  return `${fileName}:${createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 32)}`;
}

/** One hooks line of `sessionId` as the daemon stores it: OTLP LogsData, service `codemie-cli`, scope `codemie.hooks`. */
export function hooksLine(sessionId: string, opts: { type?: string; at?: Date; lineId?: string } = {}): string {
  const type = opts.type ?? 'agent.prompt.submit';
  const at = opts.at ?? new Date();
  return JSON.stringify({
    resourceLogs: [{
      resource: { attributes: [attribute('service.name', 'codemie-cli'), ...(opts.lineId ? [attribute('codemie.line_id', opts.lineId)] : [])] },
      scopeLogs: [{
        scope: { name: 'codemie.hooks' },
        logRecords: [{
          timeUnixNano: `${BigInt(at.getTime()) * 1_000_000n}`,
          eventName: type,
          attributes: [attribute('event_type', type), attribute('session_id', sessionId)],
        }],
      }],
    }],
  });
}

/** One OTLP logs line of a client's own telemetry, its resource naming `resourceEmail` as `user.email`. */
export function telemetryLogsLine(sessionId: string, resourceEmail: string, opts: { lineId?: string } = {}): string {
  return JSON.stringify({
    resourceLogs: [{
      resource: {
        attributes: [
          attribute('service.name', 'claude-code'),
          attribute('user.email', resourceEmail),
          ...(opts.lineId ? [attribute('codemie.line_id', opts.lineId)] : []),
        ],
      },
      scopeLogs: [{
        scope: { name: 'com.anthropic.claude_code.events' },
        logRecords: [{ timeUnixNano: `${BigInt(Date.now()) * 1_000_000n}`, body: { stringValue: 'claude_code.user_prompt' }, attributes: [attribute('session.id', sessionId)] }],
      }],
    }],
  });
}

/**
 * Writes `<sessionId>.<stream>.jsonl` with `lines` into the sessions folder of `codemieHome`, each line given the line
 * id the daemon would give it; `mtime` sets the file's time. Returns the file's path.
 */
export function storeSession(
  codemieHome: string,
  sessionId: string,
  opts: { stream?: Stream; lines?: string[]; mtime?: Date } = {}
): string {
  const stream = opts.stream ?? 'hooks';
  const folder = join(codemieHome, 'analytics', 'sessions');
  mkdirSync(folder, { recursive: true });
  const name = `${sessionId}.${stream}.jsonl`;
  const lines = opts.lines ?? [hooksLine(sessionId, { lineId: lineIdOf(name, `${sessionId}-0`) })];
  const file = join(folder, name);
  writeFileSync(file, lines.map((line) => `${line}\n`).join(''));
  if (opts.mtime) utimesSync(file, opts.mtime, opts.mtime);
  return file;
}

const FIXTURES = resolve('./tests/integration/metrics/fixtures/claude');

/**
 * A session record of a CodeMie launcher (the golden Claude fixture), its times moved so it ends at `at`: the JSON
 * report counts it. It lives in `<codemieHome>/sessions/`, not in the local folder.
 */
export function seedTrackedSession(codemieHome: string, at: Date = new Date()): string {
  const session = JSON.parse(readFileSync(join(FIXTURES, 'expected-session.json'), 'utf-8')) as {
    sessionId: string;
    startTime: number;
    correlation: { detectedAt: number };
    sync: { metrics: { lastProcessedTimestamp: number } };
  };
  const shift = at.getTime() - session.sync.metrics.lastProcessedTimestamp;
  session.startTime += shift;
  session.correlation.detectedAt += shift;
  session.sync.metrics.lastProcessedTimestamp += shift;
  const metrics = readFileSync(join(FIXTURES, 'expected-metrics.jsonl'), 'utf-8')
    .split('\n')
    .filter(Boolean)
    .map((line) => {
      const record = JSON.parse(line) as { timestamp: string };
      record.timestamp = new Date(Date.parse(record.timestamp) + shift).toISOString();
      return JSON.stringify(record);
    });
  const folder = join(codemieHome, 'sessions');
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, `${session.sessionId}.json`), JSON.stringify(session, null, 2));
  writeFileSync(join(folder, `${session.sessionId}_metrics.jsonl`), `${metrics.join('\n')}\n`);
  return session.sessionId;
}
