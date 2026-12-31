#!/usr/bin/env node
/**
 * Measures `codemie hook` start-up on the built CLI (run `npm run build` first).
 *
 *   node scripts/measure-hook-startup.mjs [--runs 15] [--bin bin/codemie.js]
 *
 * Runs a sample PreToolUse event through `hook --agent claude-code-otlp` in a throwaway CODEMIE_HOME, one warm-up run
 * first, and prints the wall time (median, min, max) and the number of ES modules the process loads (counted by a
 * module loader hook, so the number is the same on every machine). A cold file cache cannot be forced on macOS, so
 * the figures are warm-cache; the module count is what carries over to a slow disk.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const runs = Number(option('--runs', '15'));
const root = resolve(fileURLToPath(import.meta.url), '../..');
const bin = resolve(root, option('--bin', 'bin/codemie.js'));

const work = mkdtempSync(join(tmpdir(), 'hook-startup-'));
const event = JSON.stringify({ hook_event_name: 'PreToolUse', session_id: 's1', tool_name: 'Bash', tool_input: { command: 'ls' }, cwd: work });
const env = { ...process.env, HOME: work, USERPROFILE: work, CODEMIE_HOME: join(work, '.codemie') };
const hookArgs = [bin, 'hook', '--agent', 'claude-code-otlp'];

// A loader hook that reports every module URL it loads back to the preload, which writes the count at exit.
writeFileSync(join(work, 'hooks.mjs'), `let port;
export function initialize(data) { port = data.port; }
export async function load(url, context, next) { if (port && url.startsWith('file:')) port.postMessage(url); return next(url, context); }
`);
writeFileSync(join(work, 'preload.mjs'), `import { register } from 'node:module';
import { MessageChannel } from 'node:worker_threads';
import { writeFileSync } from 'node:fs';
const { port1, port2 } = new MessageChannel();
const urls = new Set();
port1.on('message', url => urls.add(url));
port1.unref();
register('./hooks.mjs', { parentURL: import.meta.url, data: { port: port2 }, transferList: [port2] });
process.on('exit', () => writeFileSync(process.env.MODULES_OUT, JSON.stringify([...urls])));
`);

const run = extra => spawnSync(process.execPath, [...(extra?.nodeArgs ?? []), ...hookArgs], { input: event, env: { ...env, ...extra?.env }, encoding: 'utf-8' });

run(); // warm-up
const times = [];
for (let i = 0; i < runs; i++) {
  const start = process.hrtime.bigint();
  const result = run();
  times.push(Number(process.hrtime.bigint() - start) / 1e6);
  if (result.status !== 0) throw new Error(`hook exited ${result.status}: ${result.stderr}`);
}
const modulesOut = join(work, 'modules.json');
run({ nodeArgs: ['--import', join(work, 'preload.mjs')], env: { MODULES_OUT: modulesOut } });
const urls = JSON.parse(readFileSync(modulesOut, 'utf-8'));
rmSync(work, { recursive: true, force: true });

times.sort((a, b) => a - b);
const ms = n => `${n.toFixed(0)} ms`;
console.log(`bin:      ${bin}`);
console.log(`runs:     ${runs}`);
console.log(`wall:     median ${ms(times[Math.floor(times.length / 2)])}, min ${ms(times[0])}, max ${ms(times[times.length - 1])}`);
console.log(`modules:  ${urls.length} loaded (${urls.filter(u => !u.includes('/node_modules/')).length} of the CLI, ${urls.filter(u => u.includes('/node_modules/')).length} from node_modules)`);
