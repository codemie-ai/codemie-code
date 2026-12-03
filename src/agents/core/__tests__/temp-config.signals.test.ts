/**
 * The per-launch settings file that carries the session proxy's launch key (CR-013): removed on a signal-driven
 * teardown as well as on a normal exit, never earlier (`--resume` reads it again during the session).
 * @group unit
 */
import { afterEach, describe, expect, it } from 'vitest';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { writeSecretConfigToTempFile } from '../temp-config.js';

describe('writeSecretConfigToTempFile — teardown', () => {
  const keepAlive = (): void => undefined;

  afterEach(() => {
    process.removeListener('SIGHUP', keepAlive);
    process.removeListener('SIGTERM', keepAlive);
  });

  it.each(['SIGHUP', 'SIGTERM'] as const)('removes the file when the launcher is torn down by %s', (signal) => {
    // Another listener stands in for the launcher's own signal handling, so the default action is not re-raised here.
    process.on(signal, keepAlive);
    const file = writeSecretConfigToTempFile('{"env":{"OTEL_EXPORTER_OTLP_HEADERS":"Authorization=Bearer test-key"}}', 'claude-settings-test');
    expect(readFileSync(file, 'utf-8')).toContain('test-key');
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o777).toBe(0o600);

    process.emit(signal);

    expect(existsSync(file)).toBe(false);
  });
});
