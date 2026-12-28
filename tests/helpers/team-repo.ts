/**
 * The steps every journey of the local folder shares: a team git repository to deliver into (a local bare repository
 * reached as `file://`), what was delivered to it, the line ids of OTLP lines, and the wait for the sweep to move a
 * set of sessions out of the spool.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { expect, vi } from 'vitest';
import type { LocalFolderHome } from './local-folder-home.js';

type Attribute = { key: string; value: { stringValue?: string } };

export interface TeamRepo {
  /** The URL `sync install --git-repo` takes. */
  url: string;
  /** What the newest commit holds in the folder of `slug`, by file name; the install's push check (a dotfile) left out. */
  delivered(slug?: string): Map<string, Buffer>;
}

/** A bare repository with one commit on `main`, under `h.root`. `h.env` must allow the `file` protocol for the CLI. */
export function teamRepo(h: LocalFolderHome): TeamRepo {
  const bare = join(h.root, 'team.git');
  const seed = join(h.root, 'team-seed');
  const git = (args: string[], cwd: string) =>
    execFileSync('git', args, { cwd, stdio: 'pipe', env: { ...process.env, GIT_CONFIG_GLOBAL: h.env.GIT_CONFIG_GLOBAL } });
  git(['init', '-q', '--bare', '-b', 'main', bare], h.root);
  git(['clone', '-q', bare, seed], h.root);
  writeFileSync(join(seed, 'README.md'), 'team analytics\n');
  git(['add', '-A'], seed);
  git(['-c', 'user.name=seed', '-c', 'user.email=seed@example.com', 'commit', '-q', '-m', 'seed'], seed);
  git(['push', '-q', 'origin', 'HEAD:main'], seed);
  let clones = 0;
  return {
    url: pathToFileURL(bare).href,
    delivered(slug = 'dev-example-com') {
      const dir = join(h.root, `team-clone-${(clones += 1)}`);
      execFileSync('git', ['clone', '-q', bare, dir], { stdio: 'pipe' });
      const folder = join(dir, slug);
      if (!existsSync(folder)) return new Map();
      // `.codemie-sync-check` is the install's push-access check, committed there by design.
      return new Map(readdirSync(folder).filter((name) => !name.startsWith('.')).map((name) => [name, readFileSync(join(folder, name))]));
    },
  };
}

/** The `codemie.line_id` of every resource of every OTLP line in `lines`. */
export function lineIds(lines: string[]): string[] {
  return lines.flatMap((line) => {
    const parsed = JSON.parse(line) as Record<string, Array<{ resource?: { attributes?: Attribute[] } }>>;
    return Object.values(parsed).flat().flatMap((entry) =>
      (entry.resource?.attributes ?? []).filter((a) => a.key === 'codemie.line_id').map((a) => a.value.stringValue ?? ''));
  });
}

export const gunzipLines = (bytes: Buffer): string[] => gunzipSync(bytes).toString('utf-8').split('\n').filter(Boolean);

/** The line ids of everything in `analytics/sessions/`, every one asserted unique. */
export function movedLineIds(h: LocalFolderHome): string[] {
  const dir = join(h.codemieHome, 'analytics', 'sessions');
  const ids = readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
    .flatMap((name) => lineIds(readFileSync(join(dir, name), 'utf-8').split('\n').filter(Boolean)));
  expect(new Set(ids).size).toBe(ids.length);
  return ids;
}

/** Waits until every file of `files` is in `analytics/sessions/`, nothing of `sessionIds` in the spool and no move half done. */
export async function waitForMoves(h: LocalFolderHome, files: string[], sessionIds: string[]): Promise<void> {
  const sessions = join(h.codemieHome, 'analytics', 'sessions');
  const spool = join(h.codemieHome, 'analytics', 'spool');
  await vi.waitFor(() => {
    const moved = existsSync(sessions) ? readdirSync(sessions) : [];
    for (const name of files) expect(moved, name).toContain(name);
    expect(moved.filter((name) => name.endsWith('.moving'))).toEqual([]);
    const left = existsSync(spool) ? readdirSync(spool) : [];
    for (const id of sessionIds) expect(left.filter((name) => name.startsWith(id) && name.endsWith('.ndjson')), id).toEqual([]);
  }, { timeout: 20_000, interval: 200 });
}

/** The spool timers of a daemon that moves a session within seconds. */
export const SHORT_MOVE_TIMERS = {
  OTLP_SWEEP_INTERVAL_MINUTES: '0.005',
  OTLP_ENDED_SESSION_GRACE_MINUTES: '0.02',
  OTLP_ABANDONED_SESSION_GRACE_MINUTES: '0.05',
};
