/**
 * A machine whose background proxy sends to a CodeMie project, with no login and no backend: the stored project record
 * and the connection record `proxy connect` writes, a profile of that project, and a project daemon started by hand
 * with a JWT that is never checked (its upstream is a loopback port nothing listens on, and no request reaches it).
 * The VS Code Claude Code extension may be routed to the daemon, as `proxy connect --vscode-claude-code` leaves it.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { delimiter, join, resolve } from 'node:path';
import { expect } from 'vitest';
import { isolatedEnv } from './isolated-cli.js';
import { alive, DAEMON_DIST, stateOf } from './local-daemon.js';
import { spawnPty } from './pty-session.js';
import { vsCodeDir, type LocalFolderHome } from './local-folder-home.js';

export const PROJECT = 'proj-a';
export const PROFILE = 'p1';
const GATEWAY_KEY = 'codemie-project-gateway-key';

/** A JWT the daemon holds and never sends: no request reaches its upstream. */
function dummyJwt(): string {
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${part({ alg: 'none', typ: 'JWT' })}.${part({ sub: 'dev', exp: 4_102_444_800 })}.sig`;
}

export interface ProjectMachine {
  /** The upstream the records name: a loopback port nothing listens on. */
  environmentUrl: string;
  /** The hand-started project daemon's pid. */
  pid: number;
}

/** The VS Code Claude Code route `proxy connect --vscode-claude-code` writes for the daemon on `port`. */
export function routeVsCodeClaudeCode(h: LocalFolderHome, port: number): string {
  const settings = join(vsCodeDir(h.userHome), 'User', 'settings.json');
  mkdirSync(join(vsCodeDir(h.userHome), 'User'), { recursive: true });
  writeFileSync(settings, JSON.stringify({
    'editor.fontSize': 13,
    'claudeCode.environmentVariables': [
      { name: 'ANTHROPIC_BASE_URL', value: `http://127.0.0.1:${port}` },
      { name: 'ANTHROPIC_AUTH_TOKEN', value: GATEWAY_KEY },
    ],
  }, null, 2));
  return settings;
}

/** The profile of the project, as `codemie setup` writes a JWT profile, with no other profile. */
export function projectProfile(h: LocalFolderHome, environmentUrl: string): void {
  writeFileSync(join(h.codemieHome, 'codemie-cli.config.json'), JSON.stringify({
    version: 2,
    activeProfile: PROFILE,
    profiles: {
      [PROFILE]: {
        name: PROFILE, provider: 'bearer-auth', authMethod: 'jwt', baseUrl: environmentUrl, codeMieUrl: environmentUrl,
        codeMieProject: PROJECT, model: 'claude-sonnet-5-5',
      },
    },
  }));
}

/** The environment a process needs to start the project's daemon: the JWT it is never asked to send. */
export function projectAuthEnv(): Record<string, string> {
  return { CODEMIE_JWT_TOKEN: dummyJwt() };
}

/** Starts a project daemon by hand on `h.port`, its state in `h`'s CODEMIE_HOME; resolves with its pid once written. */
export async function startProjectDaemon(h: LocalFolderHome, environmentUrl: string): Promise<number> {
  const child = spawn(process.execPath, [
    DAEMON_DIST,
    '--target-url', environmentUrl, '--provider', 'bearer-auth', '--auth-method', 'jwt', '--profile', PROFILE,
    '--model', 'claude-sonnet-5-5', '--project', PROJECT, '--project-binding', 'own', '--gateway-key', GATEWAY_KEY,
    '--state-file', join(h.codemieHome, 'proxy-daemon.json'), '--port', String(h.port),
    '--sync-api-url', environmentUrl, '--sync-codemie-url', environmentUrl,
  ], {
    detached: true,
    stdio: 'ignore',
    env: { ...h.env, HOME: h.userHome, USERPROFILE: h.userHome, CODEMIE_HOME: h.codemieHome, ...projectAuthEnv() },
  });
  child.unref();
  const pid = child.pid!;
  await expect.poll(() => stateOf(h.codemieHome)?.pid === pid && alive(pid), { timeout: 15_000, interval: 100 }).toBe(true);
  return pid;
}

/**
 * Makes `h` a project machine: the profile, the stored project record, the connection record and a project daemon on
 * `h.port`, started by hand; resolves once its state is written.
 */
export async function projectMachine(h: LocalFolderHome, upstreamPort: number): Promise<ProjectMachine> {
  const environmentUrl = `http://127.0.0.1:${upstreamPort}`;
  projectProfile(h, environmentUrl);
  writeFileSync(join(h.codemieHome, 'background-destination.json'), JSON.stringify({
    version: 1, project: PROJECT, environmentUrl, owner: PROFILE, loginUrl: environmentUrl, savedAt: Date.now(),
  }));
  writeFileSync(join(h.codemieHome, 'proxy-connection.json'), JSON.stringify({ version: 1, profile: PROFILE, updatedAt: new Date().toISOString(), port: h.port }));
  return { environmentUrl, pid: await startProjectDaemon(h, environmentUrl) };
}

/**
 * `codemie <args>` in a terminal (a PTY) in `h`'s homes with `pathPrefix` first on PATH, answering the replacement
 * question `question` with `answer`; resolves with what it printed and its exit code.
 */
export async function answerInTerminal(
  h: LocalFolderHome,
  pathPrefix: string,
  args: string[],
  question: RegExp,
  answer: 'n' | 'y'
): Promise<{ lines: string[]; exitCode: number | null }> {
  const env: Record<string, string> = {
    ...(isolatedEnv() as Record<string, string>),
    NO_COLOR: '1',
    FORCE_COLOR: '0',
    CODEMIE_HOME: h.codemieHome,
    HOME: h.userHome,
    USERPROFILE: h.userHome,
    ...h.env,
  };
  env.PATH = `${pathPrefix}${delimiter}${env.PATH}`;
  const session = spawnPty(process.execPath, [resolve('./bin/codemie.js'), ...args], { cwd: h.cwd, env });
  await session.waitFor(question, 30_000);
  session.write(`${answer}\r`);
  await session.exit(45_000);
  return { lines: session.lines(), exitCode: session.exitCode() };
}

/** The replacement question `sync install` asks on a project machine. */
export const REPLACE_QUESTION = /Replace it with the local folder\? \(y\/N\)/;
