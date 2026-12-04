import type { AgentMetadata } from '../../core/types.js';
import { AgyPlugin, AgyPluginMetadata } from './agy.plugin.js';

/**
 * Antigravity CLI ACP Plugin Metadata
 *
 * agy has native ACP support in the same binary (`agy acp`, stdio JSON-RPC), so this
 * variant only changes the identity and the arguments. Editors such as Zed and
 * JetBrains launch it.
 */
export const AgyAcpPluginMetadata: AgentMetadata = {
  ...AgyPluginMetadata,

  name: 'agy-acp',
  displayName: 'Antigravity CLI ACP',
  description: 'Antigravity CLI ACP mode for editor integration (Zed, JetBrains, etc.)',

  // Separate clientType for analytics distinction
  ssoConfig: {
    enabled: true,
    clientType: 'codemie-agy-acp',
  },

  // The ACP client drives everything over stdio
  flagMappings: {},

  // `agy acp` has no --effort flag; the editor picks a model's effort through its variant id
  reasoningEffort: undefined,

  // stdout is the JSON-RPC channel
  silentMode: true,

  postInstallHints: [
    'Configure in your IDE:',
    '',
    'Zed (~/.config/zed/settings.json):',
    '  "agent_servers": { "agy": { "command": "codemie-agy-acp" } }',
    '',
    'JetBrains (~/.jetbrains/acp.json):',
    '  "agent_servers": { "Antigravity CLI via CodeMie": { "command": "codemie-agy-acp" } }',
    '',
    'JetBrains AIR (~/Library/Application Support/JetBrains/Air/acp.json):',
    '  "agent_servers": { "Antigravity CLI via CodeMie": { "command": "codemie-agy-acp" } }',
  ],

  lifecycle: {
    ...AgyPluginMetadata.lifecycle,
    // `agy acp` has no --model flag: its default model is the first entry of AGY_LLM_GATEWAY_MODELS.
    enrichArgs: (args) => ['acp', ...args],
  },
};

/**
 * Antigravity CLI ACP Plugin: the same agy binary, install and analytics as AgyPlugin.
 */
export class AgyAcpPlugin extends AgyPlugin {
  constructor() {
    super(AgyAcpPluginMetadata);
  }
}
