/**
 * Orca runner: hard timeout and kill, output capture. Uses a local node child, never a real Orca.
 * @group unit
 */
import { describe, expect, it } from 'vitest';
import { createRunner } from '../runner.js';

describe('createRunner', () => {
  it('returns code, stdout and stderr of a finished command', async () => {
    const run = createRunner(process.execPath, 5000);
    const ok = await run(['-e', 'process.stdout.write("out");process.stderr.write("err")']);
    expect(ok).toEqual({ code: 0, stdout: 'out', stderr: 'err' });
  });

  it('reports a non-zero exit code instead of throwing', async () => {
    const run = createRunner(process.execPath, 5000);
    const failed = await run(['-e', 'process.exit(3)']);
    expect(failed.code).toBe(3);
  });

  it('kills a hanging command at the timeout and rejects', async () => {
    const run = createRunner(process.execPath, 300);
    const started = Date.now();
    await expect(run(['-e', 'setInterval(()=>{},1000)'])).rejects.toThrow(/timed out/);
    expect(Date.now() - started).toBeLessThan(3000);
  });
});
