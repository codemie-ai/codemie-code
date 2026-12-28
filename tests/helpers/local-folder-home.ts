/**
 * A machine of the local folder for a CLI integration test: a private CODEMIE_HOME and user home, a global git config
 * with the user's email, the clients the case puts on the machine, and the port its daemon is to listen on. Every
 * home a client writer reads (git, VS Code, Copilot, XDG, AppData) points inside the case's folder, and PATH holds only
 * `node` and the system folders, so a client installed on the developer's machine is never found.
 */
import { spawnSync } from 'child_process';
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { realDir } from './isolated-cli.js';
import { STALE_STARTED_AT } from './local-daemon.js';

export type LocalClientName = 'claude-code' | 'copilot-cli' | 'copilot-chat';

export interface LocalFolderHome {
  root: string;
  codemieHome: string;
  userHome: string;
  /** The working folder of the CLI runs. */
  cwd: string;
  /** The env every CLI run and hook of the case gets. */
  env: Record<string, string>;
  /** The daemon's port: the port of the stale daemon state the home starts with. */
  port: number;
}

export interface LocalFolderHomeOptions {
  clients: LocalClientName[];
  /** `git config --global user.email`; `null` writes none. */
  email?: string | null;
  port: number;
  /** CODEMIE_HOME relative to the case's folder; by default `<user home>/.codemie`, where Copilot Chat takes a hook file. */
  codemieHome?: string;
}

/** The VS Code user-data folder of `userHome` on this platform, as the CLI resolves it with the case's env. */
export function vsCodeDir(userHome: string): string {
  if (process.platform === 'darwin') return join(userHome, 'Library', 'Application Support', 'Code');
  if (process.platform === 'win32') return join(userHome, 'Code');
  return join(userHome, '.config', 'Code');
}

export function claudeSettingsPath(userHome: string): string {
  return join(userHome, '.claude', 'settings.json');
}

function stub(path: string): void {
  writeFileSync(path, '#!/bin/sh\nexit 0\n', 'utf-8');
  chmodSync(path, 0o755);
}

export function localFolderHome(sandbox: string, name: string, options: LocalFolderHomeOptions): LocalFolderHome {
  const root = realDir(join(sandbox, name));
  const userHome = realDir(join(root, 'user-home'));
  const codemieHome = realDir(options.codemieHome === undefined ? join(userHome, '.codemie') : join(root, options.codemieHome));
  const gitConfig = join(userHome, '.gitconfig');
  const email = options.email === undefined ? 'dev@example.com' : options.email;
  writeFileSync(gitConfig, `[init]\n\tdefaultBranch = main\n${email === null ? '' : `[user]\n\temail = ${email}\n\tname = Dev\n`}`);

  // A Copilot CLI is looked up by this path alone, so one on the developer's PATH is never found.
  const copilot = join(root, 'clients', 'copilot');
  realDir(join(root, 'clients'));
  if (options.clients.includes('claude-code')) {
    mkdirSync(join(userHome, '.local', 'bin'), { recursive: true });
    stub(join(userHome, '.local', 'bin', 'claude'));
    mkdirSync(join(userHome, '.claude'), { recursive: true });
  }
  if (options.clients.includes('copilot-cli')) {
    stub(copilot);
    mkdirSync(join(userHome, '.copilot'), { recursive: true });
  }
  if (options.clients.includes('copilot-chat')) mkdirSync(join(vsCodeDir(userHome), 'User'), { recursive: true });

  // The port a local daemon is started on comes from the last daemon state when no connection record names one (a
  // record with no profile is ignored), else it is 4001, which may be the developer's own proxy.
  writeFileSync(join(codemieHome, 'proxy-daemon.json'), JSON.stringify(staleLocalState(options.port)));

  return {
    root,
    codemieHome,
    userHome,
    cwd: realDir(join(root, 'project')),
    port: options.port,
    env: {
      ...minimalPath(root),
      GIT_CONFIG_GLOBAL: gitConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      APPDATA: userHome,
      LOCALAPPDATA: userHome,
      XDG_CONFIG_HOME: join(userHome, '.config'),
      COPILOT_HOME: join(userHome, '.copilot'),
      CODEX_HOME: join(userHome, '.codex'),
      CODEMIE_COPILOT_BIN: copilot,
      DO_NOT_TRACK: '1',
    },
  };
}

/** The pid of a process that has exited. */
function deadPid(): number {
  const child = spawnSync(process.execPath, ['-e', '']);
  return child.pid;
}

/** The state of a local daemon that is no longer running, on `port`. */
export function staleLocalState(port: number): Record<string, unknown> {
  return {
    pid: deadPid(),
    port,
    url: `http://127.0.0.1:${port}`,
    profile: '',
    gatewayKey: 'codemie-proxy',
    mode: 'local',
    startedAt: STALE_STARTED_AT,
  };
}

/**
 * PATH of `node` alone and the system folders (git, openssl, script): a `claude` or `copilot` of the developer's is not
 * on it. The system folders still hold the real `launchctl` on macOS: a case that reaches the scheduler puts the
 * stand-ins first. Windows keeps its PATH.
 */
function minimalPath(root: string): Record<string, string> {
  if (process.platform === 'win32') return {};
  const bin = realDir(join(root, 'node-bin'));
  symlinkSync(process.execPath, join(bin, 'node'));
  return { PATH: [bin, '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':') };
}
