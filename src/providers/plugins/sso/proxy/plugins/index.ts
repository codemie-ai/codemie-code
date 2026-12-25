/**
 * Core Proxy Plugins
 *
 * KISS: Single file to register all core plugins
 * Extensibility: Easy to add new plugins
 */

import { getPluginRegistry } from './registry.js';
import { MCPAuthPlugin } from './mcp-auth.plugin.js';
import { EndpointBlockerPlugin } from './endpoint-blocker.plugin.js';
import { GatewayKeyPlugin } from './gateway-key.plugin.js';
import { ClientAttributionPlugin } from './client-attribution.plugin.js';
import { ModelValueGuardPlugin } from './model-value-guard.plugin.js';
import { DesktopModelsPlugin } from './desktop-models.plugin.js';
import { AuthInjectionPlugin } from './auth-injection.plugin.js';
import { SSOSessionExpiryPlugin } from './sso-session-expiry.plugin.js';
import { HeaderInjectionPlugin } from './header-injection.plugin.js';
import { RequestSanitizerPlugin } from './request-sanitizer.plugin.js';
import { ClaudeRequestNormalizerPlugin } from './claude-request-normalizer.plugin.js';
import { BackgroundRequestNormalizerPlugin } from './background-request-normalizer.plugin.js';
import { ToolsGuardPlugin } from './tools-guard.plugin.js';
import { KimiRequestNormalizerPlugin } from './kimi-request-normalizer.plugin.js';
import { CodexRequestNormalizerPlugin } from './codex-request-normalizer.plugin.js';
import { CodexEncryptedContentSanitizerPlugin } from './codex-encrypted-content-sanitizer.plugin.js';
import { CopilotEncryptedContentSanitizerPlugin } from './copilot-encrypted-content-sanitizer.plugin.js';
import { VsCodeRequestNormalizerPlugin } from './vscode-request-normalizer.plugin.js';
import { LoggingPlugin } from './logging.plugin.js';
import { RoutingHeaderInjectorPlugin } from './routing-header-injector.plugin.js';
import { SSOSessionSyncPlugin } from './sso.session-sync.plugin.js';
import { OtlpPlugin } from './otlp.plugin.js';
import { LocalAnalyticsPlugin } from './local-analytics.plugin.js';
import { NoUpstreamPlugin } from './no-upstream.plugin.js';
import { VersionGatePlugin } from './version-gate.plugin.js';
import { copilotHookLifecycle } from './otlp-spool/copilot-usage-enrichment.js';

/**
 * Register core plugins
 * Called at app startup
 */
export function registerCorePlugins(): void {
  const registry = getPluginRegistry();

  // Register in any order (priority determines execution order)
  registry.register(new MCPAuthPlugin()); // Priority 3 - MCP auth relay routing
  registry.register(new EndpointBlockerPlugin()); // Priority 5 - blocks unwanted endpoints early
  registry.register(new GatewayKeyPlugin()); // Priority 7 - validates local gateway auth, strips header before upstream
  registry.register(new ClientAttributionPlugin()); // Priority 8, after the gateway key's 7 - settles the request's client (a shared-key Cowork request is claude-desktop) and its Desktop repository
  registry.register(new ModelValueGuardPlugin()); // Priority 8.5, after the client attribution - answers a 400 to a Claude-path request whose model value is not a plain model name
  registry.register(new DesktopModelsPlugin()); // Priority 9, after the client attribution - answers Claude Desktop's /v1/models from the project's catalog
  registry.register(new AuthInjectionPlugin()); // Priority 10 - injects the resolved credential's headers (cookies or a JWT)
  registry.register(new SSOSessionExpiryPlugin()); // Priority 11 - relabels a rejected session (an oauth2-proxy redirect to /oauth2/start, or the backend's "Authentication failed" 401; acted on alone — see the plugin's own header comment for why) as a parseable 401 and triggers re-auth before any other onUpstreamResponse plugin sees it
  registry.register(new ClaudeRequestNormalizerPlugin()); // Priority 14 - normalizes thinking params for claude models
  registry.register(new BackgroundRequestNormalizerPlugin()); // Priority 14 - forces cheap background calls (e.g. title-gen) onto haiku
  registry.register(new KimiRequestNormalizerPlugin()); // Priority 14 - caps Kimi output token requests for upstream limits
  registry.register(new CodexRequestNormalizerPlugin()); // Priority 14 - maps the Codex app's undated model names onto dated CodeMie deployments
  registry.register(new ToolsGuardPlugin()); // Priority 14 - injects a placeholder tool when tool history has no tools (Bedrock compatibility shim)
  registry.register(new RequestSanitizerPlugin()); // Priority 15 - strips unsupported reasoning params
  registry.register(new CodexEncryptedContentSanitizerPlugin()); // Priority 16 - forwards Responses reasoning state; strips it only after upstream rejects a replay
  registry.register(new CopilotEncryptedContentSanitizerPlugin()); // Priority 16 - retries Copilot once after encrypted reasoning replay rejection
  registry.register(new VsCodeRequestNormalizerPlugin()); // Priority 17 - constrains VS Code user identifiers
  registry.register(new HeaderInjectionPlugin());
  registry.register(new LoggingPlugin()); // Always enabled - logs to log files at INFO level
  registry.register(new RoutingHeaderInjectorPlugin()); // Priority 55 - copies router decision headers onto the response body so agents persist them
  registry.register(new VersionGatePlugin()); // Priority 90 - keeps the gateway's 426 version gate visible, with guidance that matches the install type
  registry.register(new SSOSessionSyncPlugin()); // Priority 100 - syncs sessions via multiple processors
  registry.register(new OtlpPlugin(copilotHookLifecycle)); // Priority 10 - OTLP ingestion
  registry.register(new LocalAnalyticsPlugin(), { enabled: false }); // Priority 10 - the local daemon's intake into the local spool
  registry.register(new NoUpstreamPlugin(), { enabled: false }); // Priority 1000 - the local daemon's 404 for every request nothing else took
}

// Auto-register on import
registerCorePlugins();

// Re-export for convenience
export {
  MCPAuthPlugin,
  EndpointBlockerPlugin,
  GatewayKeyPlugin,
  ClientAttributionPlugin,
  ModelValueGuardPlugin,
  DesktopModelsPlugin,
  AuthInjectionPlugin,
  SSOSessionExpiryPlugin,
  HeaderInjectionPlugin,
  RequestSanitizerPlugin,
  ClaudeRequestNormalizerPlugin,
  BackgroundRequestNormalizerPlugin,
  KimiRequestNormalizerPlugin,
  CodexRequestNormalizerPlugin,
  ToolsGuardPlugin,
  CodexEncryptedContentSanitizerPlugin,
  CopilotEncryptedContentSanitizerPlugin,
  VsCodeRequestNormalizerPlugin,
  LoggingPlugin,
  RoutingHeaderInjectorPlugin,
  VersionGatePlugin,
};
export { SSOSessionSyncPlugin } from './sso.session-sync.plugin.js';
export { getPluginRegistry, resetPluginRegistry } from './registry.js';
export * from './types.js';
