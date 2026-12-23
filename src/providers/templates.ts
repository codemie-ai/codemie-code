/**
 * Registers the provider templates alone, without each provider's setup steps, health check, model proxy and proxy
 * stack (providers/index.ts loads those). Configuration code reads a template's properties (`authType`,
 * `customProperties`, its env export), and a hook runs that code on every agent tool call, so it loads only this.
 */
import './plugins/ollama/ollama.template.js';
import './plugins/sso/sso.template.js';
import './plugins/jwt/jwt.template.js';
import './plugins/litellm/litellm.template.js';
import './plugins/bedrock/bedrock.template.js';
import './plugins/anthropic-subscription/anthropic-subscription.template.js';
import './plugins/moonshot-subscription/moonshot-subscription.template.js';

export { ProviderRegistry } from './core/registry.js';
