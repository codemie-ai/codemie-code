/**
 * Shared helpers for the Azure OpenAI proxy plugin.
 */

import type { IncomingMessage } from 'http';
import { ConfigurationError } from '@/utils/errors.js';
import { logger } from '@/utils/logger.js';
import {
  DEFAULT_AZURE_API_VERSION,
  getAzureCredentialToken,
  resolveAzureAuthConfig,
  type AzureRouteCandidate,
  type AzureRoutingConfig,
} from '@/providers/plugins/azure-openai/azure-openai-routing.js';
import { ProxyError } from '../proxy-errors.js';
import { decodeBody } from './decode-body.js';
import type { PluginContext, UpstreamResponseTools } from './types.js';

export const AZURE_OPENAI_PROVIDER = 'azure-openai';
export const LOCAL_URL_BASE = 'http://127.0.0.1';

/** Routing configuration of an azure-openai launch. */
export function buildAzureRoutingConfig(context: PluginContext): AzureRoutingConfig {
  const profile = context.profileConfig;
  const authMethod = context.config.authMethod || profile?.authMethod;
  const envBearerToken = authMethod === 'jwt'
    ? ((profile?.jwtConfig?.tokenEnvVar ? process.env[profile.jwtConfig.tokenEnvVar] : undefined)
      || process.env.CODEMIE_JWT_TOKEN)
    : undefined;
  return {
    endpoint: profile?.baseUrl || context.config.targetApiUrl,
    ...resolveAzureAuthConfig({
      apiKey: profile?.apiKey,
      authMethod,
      bearerToken: context.config.jwtToken
        || getAzureCredentialToken(context.credentials)
        || envBearerToken
        || (authMethod === 'jwt' ? profile?.jwtConfig?.token : undefined),
    }),
    apiVersion: profile?.azureApiVersion || DEFAULT_AZURE_API_VERSION,
    deployment: context.config.model || profile?.model,
    mode: profile?.azureApiMode || 'auto',
  };
}

/**
 * The proxy's onRequest hook runner re-throws only ProxyError and swallows everything else, which
 * would forward the request upstream unrewritten. A configuration problem (missing deployment,
 * invalid endpoint) must instead fail the request, so it is surfaced as a 400 ProxyError.
 */
export function failClosedOnConfigError(error: unknown): never {
  if (error instanceof ConfigurationError) {
    throw new ProxyError(error.message, 400, 'AZURE_OPENAI_CONFIG');
  }
  throw error;
}

/**
 * Replaces an upstream response with a JSON error. Headers copied from the upstream response
 * (content-encoding, content-type, transfer-encoding) describe the old body and are corrected.
 */
export function jsonErrorResponse(
  tools: UpstreamResponseTools,
  source: IncomingMessage,
  statusCode: number,
  statusMessage: string,
  body: string,
): IncomingMessage {
  const replaced = tools.fromBuffer(source, Buffer.from(body, 'utf-8'));
  replaced.statusCode = statusCode;
  replaced.statusMessage = statusMessage;
  delete replaced.headers['content-encoding'];
  delete replaced.headers['transfer-encoding'];
  replaced.headers['content-type'] = 'application/json';
  return replaced;
}

/** Upper bound for a decompressed upstream error body. */
export const MAX_ERROR_BODY_BYTES = 65536;

/**
 * Decodes an upstream error body per `content-encoding`. Returns undefined (with a debug log)
 * when the encoding is unsupported, the body is corrupt, or it exceeds MAX_ERROR_BODY_BYTES.
 */
export async function decodeErrorBody(response: IncomingMessage, body: Buffer): Promise<Buffer | undefined> {
  const encoding = response.headers['content-encoding'];
  if (typeof encoding !== 'string' || !encoding) return body;
  try {
    return await decodeBody(encoding, body, MAX_ERROR_BODY_BYTES);
  } catch (error) {
    logger.debug(
      `[azure-openai] cannot decode upstream error body (content-encoding: ${encoding})`,
      error instanceof Error ? error.message : String(error),
    );
    return undefined;
  }
}

/** Reads `model` from a JSON request body and strips a leading `azure-openai/` provider prefix. */
export function readRequestModel(body: Buffer | null): string | undefined {
  if (!body) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body.toString('utf-8'));
  } catch (error) {
    logger.debug('[azure-openai] request body is not JSON; model not extracted', error instanceof Error ? error.message : String(error));
    return undefined;
  }
  const model = (parsed as { model?: unknown } | null)?.model;
  if (typeof model !== 'string') return undefined;
  const trimmed = model.trim();
  if (!trimmed) return undefined;
  if (trimmed.toLowerCase().startsWith(`${AZURE_OPENAI_PROVIDER}/`)) {
    return trimmed.slice(AZURE_OPENAI_PROVIDER.length + 1);
  }
  return trimmed;
}

export function isAzureRouteCandidate(value: unknown): value is AzureRouteCandidate {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<AzureRouteCandidate>;
  return (candidate.harnessWire === 'chat' || candidate.harnessWire === 'responses')
    && (candidate.azureWire === 'chat' || candidate.azureWire === 'responses')
    && (candidate.transport === 'classic' || candidate.transport === 'v1')
    && typeof candidate.bridged === 'boolean';
}
