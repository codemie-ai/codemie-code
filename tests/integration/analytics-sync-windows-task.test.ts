/**
 * The Windows Task Scheduler job of `codemie analytics sync install`, on a real Windows: the task's command run the way
 * Task Scheduler runs it, and a task registered, read back and deleted through the real `schtasks`. These tests are the
 * only proof of the Windows forms (the unit tests fake `schtasks` and never run `cmd.exe`); they run on Windows alone.
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { taskSchedulerXml, type JobCommand } from '../../src/cli/commands/analytics/sync/scheduler/generators.js';
import { createRealSchedulerDeps, createScheduler, findSyncJobs } from '../../src/cli/commands/analytics/sync/scheduler/index.js';
import { exec } from '../../src/utils/exec.js';

const ARGS = ['analytics', 'sync', 'run', '--scheduled'];
const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function elementText(xml: string, name: string): string {
  const text = new RegExp(`<${name}>([\\s\\S]*?)</${name}>`).exec(xml)?.[1];
  if (text === undefined) throw new Error(`no <${name}> in the task XML`);
  return text.replace(/&(amp|lt|gt|quot|apos);/g, (_, entity: string) => XML_ENTITIES[entity]);
}

describe.runIf(process.platform === 'win32')('the Windows task of analytics sync', () => {
  let dir: string;
  let script: string;
  let codemieHome: string;

  beforeEach(async () => {
    // The system temp folder may be an 8.3 short name on the Windows runner.
    dir = await mkdtemp(join(await realpath(tmpdir()), 'codemie-win-task-'));
    // A stand-in CLI: prints the home it was given and its arguments.
    script = join(dir, 'codemie.js');
    await writeFile(script, 'console.log(JSON.stringify({ home: process.env.CODEMIE_HOME, args: process.argv.slice(2) }));\n');
    codemieHome = join(dir, 'home a&b^c');
  });

  afterEach(async () => {
    await (await import('../../src/utils/logger.js')).logger.close();
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("runs its command with the home through cmd.exe: <Command> as the program, <Arguments> as one verbatim argument", async () => {
    const xml = taskSchedulerXml({ node: process.execPath, entry: script, args: ARGS, env: { CODEMIE_HOME: codemieHome } }, '03:00');
    const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => key.toUpperCase() !== 'CODEMIE_HOME'));

    const child = spawn(elementText(xml, 'Command'), [elementText(xml, 'Arguments')], { windowsVerbatimArguments: true, env });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    const code = await new Promise<number | null>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });

    expect(code).toBe(0);
    expect(JSON.parse(stdout)).toEqual({ home: codemieHome, args: ARGS });
  });

  it('registers a task, reads its command back, finds it among the sync jobs and deletes it', async () => {
    const name = `CodeMie Analytics Sync Test ${randomUUID().slice(0, 8)}`;
    const deps = createRealSchedulerDeps();
    const scheduler = createScheduler(deps, name);
    const plain: JobCommand = { node: process.execPath, entry: script, args: ARGS, env: {} };
    const withHome: JobCommand = { ...plain, env: { CODEMIE_HOME: codemieHome } };
    try {
      await scheduler.register(plain, '04:15');
      expect(await scheduler.command()).toEqual(plain);

      await scheduler.register(withHome, '04:15');
      expect(await scheduler.command()).toEqual(withHome);

      expect((await findSyncJobs(deps)).map((job) => job.name)).toContain(name);

      expect(await scheduler.unregister()).toBe(true);
      expect(await scheduler.command()).toBeNull();
    } finally {
      // Whatever failed above, no test task is left to fire; a task already deleted makes this exit non-zero.
      await exec('schtasks', ['/Delete', '/F', '/TN', name]);
    }
  });
});
