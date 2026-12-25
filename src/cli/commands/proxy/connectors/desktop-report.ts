/**
 * What `connectDesktop` shows the user: the profile label, what a source holds by category (listed before anything is
 * written) and the final report. Pure text; nothing here reads or writes a file.
 */

import type { NormalizedProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { displayName, listSource, summarizeNames, type Category, type ComposeResult } from './desktop-import.js';
import { CODEMIE_PROFILE_NAME } from './desktop-library.js';

const PLUGIN_SWITCHES_ITEM = 'plugin settings';
const DEFAULT_PROFILE_LABEL = '(unnamed profile)';
const MAX_COLLISION_NAMES = 3;

export const PROJECTS_STATEMENT =
  'Projects from an earlier gateway profile stay available in gateway mode.\n' +
  'Projects from the Claude login do not appear in gateway mode.';
export const ACCOUNT_PLUGINS_NOTE =
  'Note: claude.ai account plugins do not carry over into gateway mode. ' +
  "To use them here, add their marketplaces in Desktop's plugin settings.";
export const RESTART_NOTICE = 'Restart Claude Desktop to apply changes.';

/** The one warning about plugin content the written profile will not hold. */
export function pluginLossLine(lost: string[]): string {
  return `Not carried into the CodeMie profile: ${lost.join(', ')}.\n` +
    '  Desktop uninstalls plugins whose source the profile lacks, at its next sync.\n' +
    '  Disconnect brings your plugin sources back, but uninstalled plugins are not reinstalled.';
}

export function labelOf(name: string, id: string): string {
  return displayName(name === '' ? id : name) || DEFAULT_PROFILE_LABEL;
}

/** The categories of the source that hold something to import, with the names to show for each. */
export function categoryItems(shape: NormalizedProfile): Map<Category, string[]> {
  const listing = listSource(shape);
  const switches = shape.switches.userMarketplaces !== undefined || shape.switches.userPlugins !== undefined;
  const plugins = [...listing.plugins, ...(switches ? [PLUGIN_SWITCHES_ITEM] : []), ...listing.unrecognisedPlugin];
  const items = new Map<Category, string[]>();
  if (listing.mcp.length > 0) items.set('mcp', listing.mcp);
  if (plugins.length > 0) items.set('plugins', plugins);
  if (listing.settings.length > 0) items.set('settings', listing.settings);
  return items;
}

export function describeFound(label: string, shape: NormalizedProfile, items: Map<Category, string[]>, maxNames = 3): string {
  const listing = listSource(shape);
  const rows: string[] = [];
  if (listing.mcp.length > 0) rows.push(`  - MCP servers (${listing.mcp.length}): ${summarizeNames(listing.mcp, maxNames)}`);
  const plugins = items.get('plugins') ?? [];
  if (plugins.length > 0) rows.push(`  - Plugins (${plugins.length}): ${summarizeNames(plugins, maxNames)}`);
  if (listing.settings.length > 0) rows.push(`  - Other settings (${listing.settings.length}): ${summarizeNames(listing.settings, maxNames)}`);
  return rows.length > 0 ? [`Found in "${label}":`, ...rows].join('\n') : `Found in "${label}": nothing to import.`;
}

function importedLines(label: string, composed: ComposeResult): string[] {
  const { mcp, marketplaces, settings } = composed.imported;
  const rows: string[] = [];
  if (mcp.length > 0) rows.push(`MCP servers (${mcp.length}): ${summarizeNames(mcp)}`);
  else if (composed.collisions.length > 0) rows.push(`MCP servers: 0 imported, ${composed.collisions.length} already present`);
  if (marketplaces.length > 0) rows.push(`Plugins (${marketplaces.length}): ${summarizeNames(marketplaces)}`);
  if (settings.length > 0) rows.push(`Other settings (${settings.length}): ${summarizeNames(settings)}`);
  return rows.length > 0 ? [`Imported from "${label}":`, ...rows.map((row) => `  - ${row}`)] : [`Imported nothing from "${label}".`];
}

/** One line for every collision: the first names, then the rest as a count; the full list goes to the debug log. */
function collisionLine(collisions: ComposeResult['collisions']): string {
  const shown = collisions.slice(0, MAX_COLLISION_NAMES).map(({ name }) => `"${displayName(name)}"`).join(', ');
  const more = collisions.length - MAX_COLLISION_NAMES;
  const names = more > 0 ? `${shown} and ${more} more` : shown;
  if (collisions.length === 1) {
    const owner = collisions[0].with === 'org' ? 'published by your organisation' : 'a CodeMie default';
    return `Name collision: ${names} is also ${owner}; that entry is kept and yours was not added.`;
  }
  return `Name collision: ${names} already exist in your organisation or CodeMie; yours were not added.`;
}

export function reportLines(
  profileId: string,
  source: { label: string } | null,
  composed: ComposeResult,
  collisions: ComposeResult['collisions']
): string[] {
  const lines = [`Applied Claude Desktop profile "${CODEMIE_PROFILE_NAME}" (${displayName(profileId)}).`];
  if (source !== null) lines.push(...importedLines(source.label, composed));
  for (const { item, reason } of composed.skipped) lines.push(`Not imported: ${item} — ${reason}.`);
  if (collisions.length > 0) lines.push(collisionLine(collisions));
  if (composed.addedHosts.length > 0) {
    lines.push(`Added to the allowed hosts: ${composed.addedHosts.join(', ')} (the gateway needs ${composed.addedHosts.length === 1 ? 'it' : 'them'}).`);
  }
  if (source === null) lines.push(ACCOUNT_PLUGINS_NOTE);
  lines.push(RESTART_NOTICE);
  return lines;
}
