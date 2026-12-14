/**
 * Tools Guard Plugin
 * Priority: 14 (alongside the other request normalizers, before RequestSanitizer at 15)
 *
 * Status: compatibility SHIM. The rejecting layer is LiteLLM's Bedrock Converse transformation,
 * which refuses tool history (tool_use/tool_result, tool_calls) when `tools` is absent or empty,
 * as in compaction-style requests. This plugin injects an inert placeholder tool (and
 * optional tool_choice "none", currently disabled) based on body shape only, never on the model or a Bedrock check.
 *
 * Shape-only on purpose: the proxy sees client-side model aliases and cannot reliably tell Bedrock from
 * other upstreams. A request with tool history but no `tools` is invalid on most providers anyway, so the
 * placeholder is low-risk there; requests that already define `tools` are never touched.
 *
 * Why `modify_params` has not made this unnecessary: EPMCDME-13136 added `modify_params: true` to the
 * `codemie` repo's litellm_config.yaml for this same error, and EPMCDME-13808 reported the symptom again.
 * The reviewer's claim (unconfirmed): in LiteLLM 1.99.2 the "Bedrock doesn't support tool calling without
 * `tools=` param specified" text is raised only in `converse_transformation.py` `_transform_request_helper`
 * when `litellm.modify_params` is false (when true it adds a dummy tool). If so, the failing request hit a
 * LiteLLM process with the flag off: a deployed config or version issue, not Claude aliases or check order.
 *
 * Checked (2026-11-30, sibling `codemie` checkout): `litellm_config.yaml` sets `litellm_settings.modify_params: true`;
 * `docker-compose.yml` pins `ghcr.io/berriai/litellm:1.99.4` (the reviewer cites 1.99.2).
 * Still to check: the live deployment's effective `modify_params` and image tag, and the LiteLLM source claim.
 *
 * Owner: `codemie` repo (deployment config). Remove this plugin and `claude-tools-guard.ts` once the live
 * LiteLLM deployment is confirmed to run `modify_params` true.
 */

import { ProxyPlugin, PluginContext, ProxyInterceptor } from './types.js';
import { ProxyContext } from '../proxy-types.js';
import { logger } from '@/utils/logger.js';
import { CLAUDE_DESKTOP, VSCODE_CLAUDE_CODE } from '../proxy-clients.js';
import { applyToolsGuard } from './claude-tools-guard.js';

const ALLOWED_AGENTS: readonly string[] = [
  'codemie-code',
  'codemie-claude',
  'codemie-claude-acp',
  'codemie-opencode',
  'codemie-opencode-acp',
  'codemie-copilot',
  CLAUDE_DESKTOP,
  VSCODE_CLAUDE_CODE,
];

/**
 * Generation endpoints only (Anthropic Messages, OpenAI Chat Completions, OpenAI Responses).
 * Token-count and other auxiliary endpoints are left untouched so their results match what was sent.
 */
const GENERATION_PATH_PATTERN = /\/(?:messages|chat\/completions|responses)\/?$/;

function isGenerationEndpoint(url: string): boolean {
  const path = url.split('?', 1)[0];
  return GENERATION_PATH_PATTERN.test(path);
}

export class ToolsGuardPlugin implements ProxyPlugin {
  id = '@codemie/proxy-tools-guard';
  name = 'Tools Guard';
  version = '1.0.0';
  priority = 14; // Alongside the other request normalizers, before RequestSanitizer (15)
  clients = ALLOWED_AGENTS;

  async createInterceptor(_context: PluginContext): Promise<ProxyInterceptor> {
    return new ToolsGuardInterceptor();
  }
}

class ToolsGuardInterceptor implements ProxyInterceptor {
  name = 'tools-guard';

  async onRequest(context: ProxyContext): Promise<void> {
    if (
      !context.requestBody ||
      !context.headers['content-type']?.includes('application/json') ||
      !isGenerationEndpoint(context.url)
    ) {
      return;
    }

    let body: Record<string, unknown>;
    try {
      body = JSON.parse(context.requestBody.toString('utf-8'));
    } catch {
      return;
    }

    if (!body || typeof body !== 'object') return;

    const shape = applyToolsGuard(body);
    if (!shape) return;

    context.requestBody = Buffer.from(JSON.stringify(body), 'utf-8');
    context.headers['content-length'] = String(context.requestBody.length);

    logger.debug(`[${this.name}] Injected placeholder tool (${shape} shape): tool history present without tools`);
  }
}
