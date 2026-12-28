/**
 * A CodeMie installed with the real npm into a private prefix and home, to update it while its hooks run.
 *
 * Nothing about the updater is stubbed: npm installs packed tarballs of this checkout, and the hooks are the
 * commands CodeMie itself registered for each client. Only three things stand in for the outside world:
 *
 * - an npm registry for the `@codemieai` scope. It serves the packed versions and can hold a download, so a test
 *   acts at a known point of the install instead of guessing with timers. Other packages come from npmjs.org.
 * - `claude` and `copilot`, which only answer `--version`, and the OS scheduler commands, which do nothing.
 * - a local git folder as the analytics destination, so no sign-in is needed.
 *
 * The checks look at what a user sees (version, exit codes, stored events), not at how the update is laid out on
 * disk, with one exception: `replaced` in {@link HookLoad}.
 *
 * macOS and Linux only. Needs `npm run build` first (the package is packed from `dist/`).
 */

import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  createReadStream, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { expect } from 'vitest';

const run = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const CLI_PACKAGE = '@codemieai/code';
/** A dependency only the next version has: while its download is held, npm is in the middle of the install. */
const GATE_PACKAGE = '@codemieai/update-test-gate';
/** Renamed in the next version, so a process that loads files of both versions fails, as it does between releases. */
const RENAMED_EXPORT = 'isProcessAlive';
const COMMAND_TIMEOUT_MS = 120_000;
const EVENT_TIMEOUT_MS = 10_000;

export const NEXT_VERSION = '99.0.0';
/** A release that installs but does not start. */
export const BROKEN_VERSION = '98.0.0';
export const CLIENTS = ['claude', 'copilot-cli', 'copilot-chat'] as const;
export type Client = (typeof CLIENTS)[number];

/** Where an install can be held: before the new version is downloaded, or while npm unpacks it. */
export type InstallStage = 'download' | 'unpacking';

export interface CommandResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

export interface HookRun extends CommandResult {
  client: Client;
  sessionId: string;
  startedAt: number;
  endedAt: number;
}

export interface HookLoad {
  hooks: HookRun[];
  /** When the files of the installed package changed under the hooks; null when an update never touches them. */
  replaced: { from: number; to: number } | null;
}

interface Manifest {
  name: string;
  version: string;
  dependencies?: Record<string, string>;
  scripts?: Record<string, string>;
}

interface Tarball {
  manifest: Manifest;
  file: string;
}

export interface UpdatePackages {
  /** This checkout, installed first unless a test starts from another package. */
  readonly currentVersion: string;
  readonly current: Tarball;
  readonly broken: Tarball;
  readonly next: Tarball;
  readonly gate: Tarball;
  /** npm's download cache, shared by the sandboxes of one test file. */
  readonly cache: string;
  cleanup(): void;
}

/**
 * The network settings of the machine, which npm needs behind a proxy. `tests/setup/clean-env.ts` keeps them under
 * these names. The registry of the tests is local and is never proxied.
 */
function networkEnv(): NodeJS.ProcessEnv {
  const prefix = 'HOST_NETWORK_';
  const network = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => key.startsWith(prefix)).map(([key, value]) => [key.slice(prefix.length), value])
  );
  const noProxy = [network.NO_PROXY ?? network.no_proxy, '127.0.0.1'].filter(Boolean).join(',');
  return { ...network, NO_PROXY: noProxy, no_proxy: noProxy };
}

function readManifest(dir: string): Manifest {
  return JSON.parse(readFileSync(join(dir, 'package.json'), 'utf-8')) as Manifest;
}

async function pack(dir: string, destination: string): Promise<Tarball> {
  await run('npm', ['pack', dir, '--ignore-scripts', '--pack-destination', destination], {
    cwd: destination,
    // npm 10 runs `prepare` in spite of --ignore-scripts, which would let husky touch the checkout's git config
    env: { ...process.env, HUSKY: '0' },
    maxBuffer: 64 * 1024 * 1024,
  });
  const manifest = readManifest(dir);
  const file = join(destination, `${manifest.name.replace('@', '').replace('/', '-')}-${manifest.version}.tgz`);
  if (!existsSync(file)) throw new Error(`npm pack wrote no ${file}`);
  return { manifest, file };
}

/** Rename one exported function in every compiled file, as a release that changes an internal module does. */
function renameExport(dir: string): void {
  let files = 0;
  for (const entry of readdirSync(dir, { recursive: true, encoding: 'utf-8' })) {
    if (!entry.endsWith('.js')) continue;
    const file = join(dir, entry);
    const source = readFileSync(file, 'utf-8');
    if (!source.includes(RENAMED_EXPORT)) continue;
    writeFileSync(file, source.replaceAll(RENAMED_EXPORT, `${RENAMED_EXPORT}Next`));
    files++;
  }
  if (files < 2) throw new Error(`${RENAMED_EXPORT} is no longer shared between modules: pick another export to rename`);
}

/** Pack this checkout as the installed version, and a changed copy of it as the version to update to. */
export async function packVersions(): Promise<UpdatePackages> {
  if (!existsSync(join(REPO_ROOT, 'dist', 'cli', 'index.js'))) {
    throw new Error('dist not found: run `npm run build` before the cli integration tests.');
  }
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'codemie-update-packages-')));
  const current = await pack(REPO_ROOT, root);

  await run('tar', ['-xzf', current.file, '-C', root]);
  const nextDir = join(root, 'package');
  renameExport(join(nextDir, 'dist'));
  const manifest = readManifest(nextDir);
  manifest.version = NEXT_VERSION;
  manifest.dependencies = { ...manifest.dependencies, [GATE_PACKAGE]: '1.0.0' };
  // `npm pack` would run husky, and the copy has no node_modules to find it in
  delete manifest.scripts?.prepare;
  writeFileSync(join(nextDir, 'package.json'), JSON.stringify(manifest, null, 2));

  const next = await pack(nextDir, root);

  writeFileSync(join(nextDir, 'bin', 'codemie.js'), "#!/usr/bin/env node\nthrow new Error('this release does not start');\n");
  writeFileSync(join(nextDir, 'package.json'), JSON.stringify({ ...manifest, version: BROKEN_VERSION }, null, 2));

  const gateDir = join(root, 'gate');
  mkdirSync(gateDir);
  writeFileSync(join(gateDir, 'package.json'), JSON.stringify({ name: GATE_PACKAGE, version: '1.0.0' }));

  return {
    currentVersion: current.manifest.version,
    current,
    next,
    broken: await pack(nextDir, root),
    gate: await pack(gateDir, root),
    cache: join(root, 'npm-cache'),
    cleanup: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }),
  };
}

/** A version from npmjs.org, to start an update from what users have installed. */
export async function packPublished(version: string, packages: UpdatePackages): Promise<Tarball> {
  const destination = mkdtempSync(join(dirname(packages.current.file), 'published-'));
  await run('npm', ['pack', `${CLI_PACKAGE}@${version}`, '--pack-destination', destination], {
    cwd: destination,
    env: { ...process.env, ...networkEnv() },
  });
  const [filename] = readdirSync(destination);
  const file = join(destination, filename);
  await run('tar', ['-xzf', file, '-C', destination]);
  return { manifest: readManifest(join(destination, 'package')), file };
}

/** What went wrong in each failed hook; a client shows its stderr to the user, so output there counts too. */
export function hookFailures(hooks: HookRun[]): string[] {
  return hooks
    .filter(({ code, stderr }) => code !== 0 || stderr.trim() !== '')
    .map(({ client, code, stderr }) => `${client}: exit ${code}: ${stderr.trim().slice(0, 300)}`);
}

/** `codemie` runs this version, every client's hook succeeds and its event is stored. */
export async function expectWorking(cli: UpdateSandbox, version: string): Promise<void> {
  expect(await cli.version()).toBe(version);
  const hooks = await cli.fireEveryHook();
  expect(hookFailures(hooks)).toEqual([]);
  expect(await cli.lostEvents(hooks)).toEqual([]);
}

/** The `@codemieai` scope of an npm registry, with downloads that can be held or refused. */
class HoldingRegistry {
  latest: string;
  /** Answer 403 to downloads, as a company registry that blocks a package does. */
  refuseDownloads = false;
  private readonly server: Server;
  private readonly tarballs: Tarball[];
  private held: { name: string; version: string; reached: () => void; released: Promise<void> } | null = null;

  constructor(packages: UpdatePackages, installed: Tarball) {
    this.latest = installed.manifest.version;
    this.tarballs = [installed, packages.next, packages.broken, packages.gate];
    this.server = createServer((request, response) => {
      const path = decodeURIComponent((request.url ?? '').split('?')[0]);
      const tarball = this.tarballs.find(({ manifest }) => path === `/-/${manifest.name}/${manifest.version}.tgz`);
      if (tarball && this.refuseDownloads) {
        response.writeHead(403).end();
        return;
      }
      if (tarball) {
        void this.download(tarball).then(() => createReadStream(tarball.file).pipe(response));
        return;
      }
      const versions = this.tarballs.filter(({ manifest }) => path === `/${manifest.name}`);
      if (versions.length === 0) {
        response.writeHead(302, { location: `https://registry.npmjs.org${request.url}` }).end();
        return;
      }
      response.setHeader('content-type', 'application/json');
      response.end(JSON.stringify(this.metadata(versions)));
    });
  }

  get url(): string {
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }

  async listen(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
  }

  close(): void {
    this.server.closeAllConnections();
    this.server.close();
  }

  /** Hold the next download of this package version until `release` is called. */
  hold(name: string, version: string): { reached: Promise<void>; release: () => void } {
    let release = (): void => {};
    const released = new Promise<void>((done) => (release = done));
    const reached = new Promise<void>((done) => (this.held = { name, version, reached: done, released }));
    return { reached, release };
  }

  private async download({ manifest }: Tarball): Promise<void> {
    const { held } = this;
    if (held?.name !== manifest.name || held.version !== manifest.version) return;
    held.reached();
    await held.released;
  }

  private metadata(tarballs: Tarball[]): object {
    const { name } = tarballs[0].manifest;
    return {
      name,
      'dist-tags': { latest: name === CLI_PACKAGE ? this.latest : tarballs[0].manifest.version },
      versions: Object.fromEntries(tarballs.map(({ manifest }) => [
        manifest.version,
        { ...manifest, dist: { tarball: `${this.url}/-/${name}/${manifest.version}.tgz` } },
      ])),
    };
  }
}

interface RegisteredHook {
  event: string;
  command: string;
  args: string[];
  env: Record<string, string>;
}

/** Every hook command in a client's settings file, whatever the nesting that client uses. */
function readHooks(file: string): RegisteredHook[] {
  const settings = JSON.parse(readFileSync(file, 'utf-8')) as { env?: Record<string, string>; hooks: Record<string, unknown> };
  const found: RegisteredHook[] = [];
  const visit = (node: unknown, event: string): void => {
    if (Array.isArray(node)) {
      node.forEach((item) => visit(item, event));
    } else if (node && typeof node === 'object') {
      const { exec, args, command, hooks } = node as { exec?: string; args?: string[]; command?: string; hooks?: unknown };
      if (exec) found.push({ event, command: exec, args: args ?? [], env: settings.env ?? {} });
      else if (command) found.push({ event, command: '/bin/sh', args: ['-c', command], env: settings.env ?? {} });
      else visit(hooks, event);
    }
  };
  for (const [event, node] of Object.entries(settings.hooks)) visit(node, event);
  return found;
}

export interface SandboxOptions {
  /** The package installed first; by default this checkout. */
  installed?: Tarball;
  /**
   * Where npm is told about the registry: for the `@codemieai` scope in the user's `.npmrc`, or for everything in
   * npm's global config alone, as on a machine set up by a company.
   */
  registryIn?: 'user config' | 'global config';
}

export class UpdateSandbox {
  private readonly root = realpathSync(mkdtempSync(join(tmpdir(), 'codemie-update-')));
  private readonly home = join(this.root, 'home');
  private readonly prefix = join(this.root, 'npm');
  private readonly standIns = join(this.root, 'stand-ins');
  private readonly work = join(this.root, 'work');
  private readonly registry: HoldingRegistry;
  private readonly children = new Set<ChildProcess>();
  private readonly hooks = new Map<Client, RegisteredHook>();
  private load: { stop: () => Promise<HookLoad> } | undefined;

  private readonly installed: Tarball;

  private constructor(private readonly packages: UpdatePackages, private readonly options: SandboxOptions) {
    this.installed = options.installed ?? packages.current;
    this.registry = new HoldingRegistry(packages, this.installed);
  }

  /** Install the first version with npm and connect the three clients. */
  static async create(packages: UpdatePackages, options: SandboxOptions = {}): Promise<UpdateSandbox> {
    const sandbox = new UpdateSandbox(packages, options);
    try {
      await sandbox.install();
      await sandbox.connectClients();
      return sandbox;
    } catch (error) {
      await sandbox.dispose();
      throw error;
    }
  }

  async codemie(args: string[], env: Record<string, string> = {}): Promise<CommandResult> {
    return this.start('codemie', args, { env }).done;
  }

  async version(): Promise<string> {
    const { code, stdout, stderr } = await this.codemie(['--version']);
    return code === 0 ? (stdout.trim().split('\n').pop() ?? '') : `exit ${code}: ${stderr.trim()}`;
  }

  /** The files with the registered hooks, by path. An update must not have to change them. */
  hookFiles(): Record<string, string> {
    return Object.fromEntries(Object.values(this.clientFiles()).map((file) => [file, readFileSync(file, 'utf-8')]));
  }

  /** Make a version the newest one in the registry; its downloads can be refused. */
  publish(version: string, options: { refuseDownloads?: boolean } = {}): void {
    this.registry.latest = version;
    this.registry.refuseDownloads = options.refuseDownloads ?? false;
  }

  /** Folders that hold a copy of this CodeMie version, wherever the updater keeps them. */
  copiesOf(version: string): string[] {
    return [this.prefix, this.home].flatMap((dir) => readdirSync(dir, { recursive: true, encoding: 'utf-8' })
      .filter((file) => file.endsWith(join(...CLI_PACKAGE.split('/'), 'package.json')))
      .map((file) => dirname(join(dir, file)))
      .filter((copy) => readManifest(copy).version === version));
  }

  /**
   * Publish the next version, start an update and resolve once npm has reached `stage`, where it stays until
   * `release` or `kill`. The background check is the one any `codemie` command makes once a day.
   */
  async startUpdate(command: 'automatic' | 'self-update', stage: InstallStage): Promise<{
    done: Promise<CommandResult>;
    release: () => void;
    kill: () => Promise<void>;
  }> {
    this.publish(NEXT_VERSION);
    const { reached, release } = stage === 'download'
      ? this.registry.hold(CLI_PACKAGE, NEXT_VERSION)
      : this.registry.hold(GATE_PACKAGE, '1.0.0');
    const { child, done } = command === 'automatic'
      ? this.start('codemie', ['--version'], { env: { CODEMIE_UPDATE_CHECK_INTERVAL: '0' } })
      : this.start('codemie', ['self-update']);

    let stopped = false;
    const failedEarly = done.then(async (result) => {
      // A background installer outlives the command that started it
      await sleep(COMMAND_TIMEOUT_MS / 2, undefined, { ref: false });
      if (!stopped) throw new Error(`the update never reached the ${stage} stage: ${JSON.stringify(result)}`);
    });
    failedEarly.catch(() => undefined);
    await Promise.race([reached, failedEarly]);
    stopped = true;

    const kill = async (): Promise<void> => {
      this.killTree(child);
      await done;
      release();
    };
    return { done, release, kill };
  }

  /** Fire one hook of a client, the way the client does. */
  async fireHook(client: Client): Promise<HookRun> {
    const hook = this.hooks.get(client);
    if (!hook) throw new Error(`no hook is registered for ${client}`);
    const sessionId = `update-test-${client}-${randomUUID()}`;
    const startedAt = Date.now();
    const input = {
      cwd: this.work,
      prompt: 'hello',
      transformedPrompt: 'hello',
      hook_event_name: hook.event,
      session_id: sessionId,
      transcript_path: join(this.home, '.claude', 'projects', 'test', `${sessionId}.jsonl`),
      ...(client === 'claude' ? {} : { sessionId, timestamp: client === 'copilot-cli' ? startedAt : new Date(startedAt).toISOString() }),
    };
    const result = await this.start(hook.command, hook.args, { env: hook.env, input: JSON.stringify(input) }).done;
    return { ...result, client, sessionId, startedAt, endedAt: Date.now() };
  }

  async fireEveryHook(): Promise<HookRun[]> {
    return Promise.all(CLIENTS.map((client) => this.fireHook(client)));
  }

  /**
   * Fire the hooks of all clients one after another until `stop`, and note when the installed files change.
   * `dispose` stops them too, for a test that fails first.
   */
  keepFiringHooks(): { stop: () => Promise<HookLoad> } {
    const manifest = join(this.prefix, 'lib', 'node_modules', ...CLI_PACKAGE.split('/'), 'package.json');
    const inode = (): number | undefined => statSync(manifest, { throwIfNoEntry: false })?.ino;
    const before = inode();
    let lastUnchanged = Date.now();
    let replaced: HookLoad['replaced'] = null;
    const watch = setInterval(() => {
      const now = inode();
      if (now === before) lastUnchanged = Date.now();
      else if (now !== undefined) replaced ??= { from: lastUnchanged, to: Date.now() };
    }, 2);

    let stopping = false;
    const hooks: HookRun[] = [];
    const loops = CLIENTS.map(async (client) => {
      while (!stopping) hooks.push(await this.fireHook(client));
    });
    this.load = {
      stop: async () => {
        stopping = true;
        await Promise.all(loops);
        clearInterval(watch);
        return { hooks, replaced };
      },
    };
    return this.load;
  }

  /** The hooks whose event is missing from the local analytics folder, after waiting for late ones. */
  async lostEvents(hooks: HookRun[]): Promise<HookRun[]> {
    const deadline = Date.now() + EVENT_TIMEOUT_MS;
    for (;;) {
      const stored = this.storedEvents();
      const lost = hooks.filter(({ sessionId }) => !stored.includes(sessionId));
      if (lost.length === 0 || Date.now() > deadline) return lost;
      await sleep(200);
    }
  }

  async dispose(): Promise<void> {
    // Before the kill, or each loop would start another hook, which can start a new daemon
    const loadStopped = this.load?.stop();
    for (const child of this.children) this.killTree(child);
    await loadStopped;
    const daemon = join(this.home, '.codemie', 'proxy-daemon.json');
    if (existsSync(daemon)) {
      const { pid } = JSON.parse(readFileSync(daemon, 'utf-8')) as { pid: number };
      try {
        process.kill(pid);
      } catch {
        // Already gone
      }
    }
    this.registry.close();
    await sleep(200);
    rmSync(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }

  private async install(): Promise<void> {
    await this.registry.listen();
    for (const dir of [this.home, this.prefix, this.standIns, this.work, join(this.home, 'tmp')]) mkdirSync(dir, { recursive: true });
    // Only node and npm of this machine are on PATH: a `codemie` installed next to them must never run instead
    symlinkSync(process.execPath, join(this.standIns, 'node'));
    const { stdout } = await run('/bin/sh', ['-c', 'command -v npm']);
    symlinkSync(realpathSync(stdout.trim()), join(this.standIns, 'npm'));
    for (const name of ['launchctl', 'systemctl', 'loginctl']) this.standIn(name, 'exit 0');
    for (const name of ['claude', 'copilot']) this.standIn(name, 'echo 99.0.0');
    const global = this.options.registryIn === 'global config';
    if (global) {
      mkdirSync(join(this.prefix, 'etc'));
      writeFileSync(join(this.prefix, 'etc', 'npmrc'), `registry=${this.registry.url}/\n`);
    }
    writeFileSync(join(this.home, '.npmrc'), [
      ...(global ? [] : [`@codemieai:registry=${this.registry.url}/`]),
      `prefix=${this.prefix}`,
      `cache=${this.packages.cache}`,
      'replace-registry-host=never',
      'audit=false',
      'fund=false',
      'update-notifier=false',
      '',
    ].join('\n'));
    await this.mustRun('npm', ['install', '-g', `${CLI_PACKAGE}@${this.installed.manifest.version}`]);
  }

  private async connectClients(): Promise<void> {
    const vscode = process.platform === 'darwin'
      ? join(this.home, 'Library', 'Application Support', 'Code', 'User')
      : join(this.home, '.config', 'Code', 'User');
    for (const dir of [vscode, join(this.home, '.claude'), join(this.home, '.copilot')]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(vscode, 'settings.json'), '{}');
    writeFileSync(join(this.home, '.gitconfig'), '[user]\n\tname = Test\n\temail = dev@example.com\n');
    const destination = join(this.root, 'destination.git');
    await this.mustRun('git', ['init', '-q', '--bare', destination]);
    await this.mustRun('codemie', ['analytics', 'sync', 'install', '--git-repo', `file://${destination}`, '--include-external', 'always']);

    const events: Record<Client, RegExp> = {
      claude: /^SessionStart$/,
      'copilot-cli': /^userPrompt/,
      'copilot-chat': /^UserPromptSubmit$/,
    };
    for (const [client, file] of Object.entries(this.clientFiles()) as Array<[Client, string]>) {
      const hook = readHooks(file).find(({ event }) => events[client].test(event));
      if (!hook) throw new Error(`CodeMie registered no hook for ${client} in ${file}`);
      this.hooks.set(client, hook);
    }
  }

  private clientFiles(): Record<Client, string> {
    return {
      claude: join(this.home, '.claude', 'settings.json'),
      'copilot-cli': join(this.home, '.copilot', 'hooks', 'codemie-copilot-cli-hooks.json'),
      'copilot-chat': join(this.home, '.codemie', 'hooks', 'copilot-chat-hooks.json'),
    };
  }

  private storedEvents(): string {
    const dir = join(this.home, '.codemie', 'analytics');
    if (!existsSync(dir)) return '';
    return readdirSync(dir, { recursive: true, encoding: 'utf-8' })
      .filter((file) => file.endsWith('.ndjson'))
      .map((file) => readFileSync(join(dir, file), 'utf-8'))
      .join('\n');
  }

  private standIn(name: string, script: string): void {
    writeFileSync(join(this.standIns, name), `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  }

  private async mustRun(command: string, args: string[]): Promise<void> {
    const result = await this.start(command, args).done;
    if (result.code !== 0) throw new Error(`${command} ${args.join(' ')} failed: ${JSON.stringify(result)}`);
  }

  /** A user's shell: nothing is inherited but the network settings, so no test flag turns the update check off. */
  private env(): NodeJS.ProcessEnv {
    return {
      ...networkEnv(),
      HOME: this.home,
      TMPDIR: join(this.home, 'tmp'),
      PATH: [join(this.prefix, 'bin'), this.standIns, '/usr/bin', '/bin'].join(delimiter),
      LANG: 'en_US.UTF-8',
      NO_COLOR: '1',
    };
  }

  private start(command: string, args: string[], options: { env?: Record<string, string>; input?: string } = {}): {
    child: ChildProcess;
    done: Promise<CommandResult>;
  } {
    const env = { ...this.env(), ...options.env };
    // Its own process group, so that killTree reaches npm as well. `env` finds the command on the sandbox's PATH.
    const child = spawn('/usr/bin/env', [command, ...args], { cwd: this.work, env, detached: true });
    this.children.add(child);
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    child.stderr.on('data', (chunk) => (stderr += chunk));
    child.stdin.on('error', () => undefined);
    child.stdin.end(options.input ?? '');
    const timer = setTimeout(() => {
      stderr += `\nstopped by the test after ${COMMAND_TIMEOUT_MS} ms`;
      this.killTree(child);
    }, COMMAND_TIMEOUT_MS);
    const done = new Promise<CommandResult>((finish) => {
      const settle = (code: number | null): void => {
        clearTimeout(timer);
        this.children.delete(child);
        finish({ code, stdout, stderr });
      };
      child.on('close', settle);
      // The command could not be started, for example because the sandbox is gone
      child.on('error', (error) => {
        stderr += error.message;
        settle(null);
      });
    });
    return { child, done };
  }

  private killTree(child: ChildProcess): void {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      // Already gone
    }
  }
}
