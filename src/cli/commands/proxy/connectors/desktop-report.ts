/**
 * What `connectDesktop` shows the user: the profile label, what a source holds by category (listed before anything is
 * written) and the final report. Pure text; nothing here reads or writes a file.
 */

import type { NormalizedProfile } from '@/telemetry/clients/claude-desktop/claude-desktop.profile.js';
import { displayName, listSource, type Category, type ComposeResult } from './desktop-import.js';
import { CODEMIE_PROFILE_NAME } from './desktop-library.js';

const PLUGIN_SWITCHES_ITEM = 'plugin switches';
const DEFAULT_PROFILE_LABEL = '(unnamed profile)';
const MAX_COLLISION_NAMES = 12;

export const PROJECTS_STATEMENT =
  'Projects from an earlier gateway profile stay available in gateway mode. ' +
  'Projects from the Claude login do not appear in gateway mode.';
export const ACCOUNT_PLUGINS_NOTE =
  'Note: claude.ai account plugins do not carry over into gateway mode. ' +
  "To use them here, add their marketplaces in Desktop's plugin settings.";
export const RESTART_NOTICE = 'Restart Claude Desktop to apply changes.';

/** The one warning about plugin content the written profile will not hold. */
export function pluginLossLine(lost: string[]): string {
  return `Not carried into the CodeMie profile: ${lost.join(', ')}. Desktop uninstalls the plugins of a marketplace the applied profile lacks on its next sync. ` +
    'Disconnect restores the marketplace list, but a plugin you installed by hand is not reinstalled unless its entry says auto_install.';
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

export function describeFound(label: string, shape: NormalizedProfile, items: Map<Category, string[]>): string {
  const listing = listSource(shape);
  const parts: string[] = [];
  if (listing.mcp.length > 0) parts.push(`MCP servers (${listing.mcp.length}): ${listing.mcp.join(', ')}`);
  const plugins = items.get('plugins') ?? [];
  if (plugins.length > 0) parts.push(`plugins (${plugins.length}): ${plugins.join(', ')}`);
  if (listing.settings.length > 0) parts.push(`other settings (${listing.settings.length}): ${listing.settings.join(', ')}`);
  return parts.length > 0 ? `Found in "${label}": ${parts.join('; ')}.` : `Found in "${label}": nothing to import.`;
}

function importedLines(label: string, composed: ComposeResult): string[] {
  const { mcp, marketplaces, settings } = composed.imported;
  const parts: string[] = [];
  if (mcp.length > 0) parts.push(`MCP servers (${mcp.length}): ${mcp.join(', ')}`);
  else if (composed.collisions.length > 0) parts.push(`MCP servers: 0 imported, ${composed.collisions.length} already present`);
  if (marketplaces.length > 0) parts.push(`plugin marketplaces (${marketplaces.length}): ${marketplaces.join(', ')}`);
  if (settings.length > 0) parts.push(`other settings (${settings.length}): ${settings.join(', ')}`);
  return [parts.length > 0 ? `Imported from "${label}": ${parts.join('; ')}.` : `Imported nothing from "${label}".`];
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
  return `Name collision: ${names} are also published by your organisation or a CodeMie default; those entries are kept and yours were not added.`;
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
