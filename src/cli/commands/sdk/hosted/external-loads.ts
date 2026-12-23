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
  /** `externalLoads` plus the absolute URLs inline scripts call: what a hosted page needs. */
  hostedLoads(html: string): ExternalLoadsResult;
}

export interface OtherSite {
  host: string;
  count: number;
}

const HTML_EXTENSIONS = new Set(['.html', '.htm']);
const SCANNED_EXTENSIONS = new Set([...HTML_EXTENSIONS, '.css']);

/** What the scan found; `warning` says why there was no scan, when the scanner could not be loaded. */
export interface OtherSitesScan {
  sites: OtherSite[];
  warning?: string;
}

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

/**
 * The hosts the HTML and CSS of an input load from, with how many references each has. HTML gets the
 * hosted check, the one `html-report --hosted` runs, which also reads the absolute URLs inline scripts
 * call; CSS gets the markup check. The scan is advice, so a scanner that cannot be loaded gives a
 * warning instead of stopping the deploy.
 */
export async function scanOtherSites(input: DeployInput): Promise<OtherSitesScan> {
  let scanner: ExternalLoadsModule;
  try {
    scanner = await loadExternalLoads();
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return { sites: [], warning: `Could not scan for other sites: ${reason}` };
  }
  const counts = new Map<string, number>();
  for (const entry of input.entries) {
    const extension = path.posix.extname(entry.path).toLowerCase();
    if (entry.metadata || !SCANNED_EXTENSIONS.has(extension)) continue;
    const text = (await entry.read()).toString('utf8');
    const found = HTML_EXTENSIONS.has(extension) ? scanner.hostedLoads(text) : scanner.externalLoads(text);
    for (const [host, count] of found.hosts) {
      counts.set(host, (counts.get(host) ?? 0) + count);
    }
  }
  return { sites: [...counts].map(([host, count]) => ({ host, count })) };
}
