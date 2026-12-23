import type { OtlpAgentAdapter } from '@/agents/core/OtlpAgentAdapter.js';

/**
 * The OTLP agent adapters a hook can hand an event to, each loaded on demand. `AgentRegistry` builds every agent
 * adapter (about 20 plugins and the agent SDKs, provider code and file-format parsers behind them) on first use, which a
 * hook that needs one adapter cannot afford on every tool call, so the hook asks for its adapter here. The names are the
 * ones the registry registers the same adapters under (a test compares the two).
 */
const LOADERS: Readonly<Record<string, () => Promise<OtlpAgentAdapter>>> = {
  'claude-code-otlp': async () => new (await import('@/agents/plugins/claude-code-otlp/claude-code-otlp.plugin.js')).ClaudeCodeOtlpPlugin(),
  'copilot-chat-otlp': async () => new (await import('@/agents/plugins/copilot-chat-otlp/copilot-chat-otlp.plugin.js')).CopilotChatOtlpPlugin(),
  'copilot-cli-otlp': async () => new (await import('@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.plugin.js')).CopilotCliOtlpPlugin(),
};

export const OTLP_AGENT_NAMES: readonly string[] = Object.keys(LOADERS);

export class OtlpAgents {
  /** The adapter registered under `name`, or undefined for a name that is not an OTLP agent. */
  static async load(name: string): Promise<OtlpAgentAdapter | undefined> {
    return Object.hasOwn(LOADERS, name) ? LOADERS[name]() : undefined;
  }
}
