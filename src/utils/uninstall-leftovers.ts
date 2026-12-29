/**
 * Uninstall leftovers
 *
 * After `npm uninstall`, classifies every remaining PATH match of an agent's command: a match
 * that resolves (by realpath) into the effective prefix's global packages dir was left behind
 * by an npm package; anything else is foreign and is only reported, never removed.
 */

import type path from 'path';
import { realpath } from 'fs/promises';
import { getAllCommandMatches } from '@/utils/processes.js';
import { getCodemieOrGlobalNpmPrefix, getNpmBinDir } from '@/utils/npm-prefix.js';
import { getPathModule, isWindows } from '@/utils/platform.js';
import { logger } from '@/utils/logger.js';

export interface LeftoverReport {
  leftBehind: { path: string; packageName?: string }[];
  foreign: string[];
  unverified: boolean;
}

export interface ClassifyOptions {
  platform?: NodeJS.Platform;
  /** Effective npm prefix; defaults to the CodeMie-or-global prefix. `null` = unresolved. */
  prefix?: string | null;
}

function isInside(p: path.PlatformPath, parent: string, child: string): boolean {
  const rel = p.relative(parent, child);
  return rel !== '' && !rel.startsWith('..') && !p.isAbsolute(rel);
}

async function safeRealpath(value: string): Promise<string | null> {
  try {
    return await realpath(value);
  } catch {
    return null;
  }
}

function packageNameOf(p: path.PlatformPath, resolved: string): string | undefined {
  const parts = resolved.split(p.sep);
  const idx = parts.lastIndexOf('node_modules');
  if (idx === -1 || idx + 1 >= parts.length) {
    return undefined;
  }
  const first = parts[idx + 1];
  if (first.startsWith('@')) {
    return parts[idx + 2] ? `${first}/${parts[idx + 2]}` : undefined;
  }
  return first;
}

export async function classifyLeftovers(
  command: string,
  opts: ClassifyOptions = {}
): Promise<LeftoverReport> {
  const platform = opts.platform ?? process.platform;
  const prefix = opts.prefix === undefined ? await getCodemieOrGlobalNpmPrefix() : opts.prefix;
  const p = getPathModule(platform);
  const report: LeftoverReport = { leftBehind: [], foreign: [], unverified: false };

  const lookup = await getAllCommandMatches(command, platform);
  if (lookup.status === 'unanswered') {
    report.unverified = true;
    return report;
  }
  if (lookup.matches.length === 0) {
    return report;
  }
  if (!prefix) {
    report.foreign.push(...lookup.matches);
    return report;
  }

  const realPrefix = (await safeRealpath(prefix)) ?? prefix;
  const packagesRel = isWindows(platform) ? ['node_modules'] : ['lib', 'node_modules'];
  const packagesDir = p.join(realPrefix, ...packagesRel);
  const binDir = getNpmBinDir(prefix, platform);

  const seen = new Set<string>();
  for (const match of lookup.matches) {
    const resolved = await safeRealpath(match);
    if (resolved === null) {
      logger.warn(`Could not resolve ${match}; treating it as not installed by CodeMie`);
      if (!seen.has(match)) {
        seen.add(match);
        report.foreign.push(match);
      }
      continue;
    }
    if (seen.has(resolved)) {
      continue;
    }
    seen.add(resolved);

    const insidePackages = isInside(p, packagesDir, resolved);
    const winShim =
      isWindows(platform) &&
      p.dirname(match).toLowerCase() === binDir.toLowerCase() &&
      isInside(p, realPrefix, resolved);

    if (insidePackages || winShim) {
      report.leftBehind.push({ path: resolved, packageName: packageNameOf(p, resolved) });
    } else {
      report.foreign.push(resolved);
    }
  }
  return report;
}

export function formatLeftoverHint(
  report: LeftoverReport,
  prefix: string | null,
  globalPrefix: boolean
): string {
  const prefixArg = !globalPrefix && prefix ? ` --prefix ${prefix}` : '';
  const names = [...new Set(report.leftBehind.map(l => l.packageName).filter(Boolean))];
  if (names.length === 0) {
    const paths = report.leftBehind.map(l => l.path).join(', ');
    return `Remove the package that owns ${paths} manually: npm uninstall -g${prefixArg} <package>`;
  }
  return `Remove it manually: npm uninstall -g${prefixArg} ${names.join(' ')}`;
}
