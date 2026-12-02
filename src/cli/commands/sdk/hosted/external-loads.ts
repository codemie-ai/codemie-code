import { existsSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ConfigurationError } from '@/utils/errors.js';
import { getDirname } from '@/utils/paths.js';
import type { DeployInput } from './deploy-input.js';

export interface ExternalLoadsResult {
  hosts: Map<string, number>;
  files: Set<string>;
}

export interface ExternalLoadsModule {
  externalLoads(html: string): ExternalLoadsResult;
}

export interface OtherSite {
  host: string;
  count: number;
}

const SCANNED_EXTENSIONS = new Set(['.html', '.htm', '.css']);

/**
 * The scanner shared with the html-report skill. It sits four levels up from this directory
 * (`src/` or `dist/`), where scripts/copy-plugins.js ships the plugin tree.
 */
export async function loadExternalLoads(): Promise<ExternalLoadsModule> {
  const file = path.join(
    getDirname(import.meta.url),
    '..',
    '..',
    '..',
    '..',
    'agents',
    'plugins',
    'claude',
    'plugin',
    'skills',
    'codemie-html-report',
    'scripts',
    'external-loads.mjs',
  );
  if (!existsSync(file)) {
    throw new ConfigurationError(`The other-sites scanner was not found: ${file}`);
  }
  return (await import(pathToFileURL(file).href)) as ExternalLoadsModule;
}

/** The hosts the HTML and CSS of an input load from, with how many references each has. */
export async function scanOtherSites(input: DeployInput): Promise<OtherSite[]> {
  const { externalLoads } = await loadExternalLoads();
  const counts = new Map<string, number>();
  for (const entry of input.entries) {
    if (entry.metadata || !SCANNED_EXTENSIONS.has(path.posix.extname(entry.path).toLowerCase())) continue;
    const text = (await entry.read()).toString('utf8');
    for (const [host, count] of externalLoads(text).hosts) {
      counts.set(host, (counts.get(host) ?? 0) + count);
    }
  }
  return [...counts].map(([host, count]) => ({ host, count }));
}
