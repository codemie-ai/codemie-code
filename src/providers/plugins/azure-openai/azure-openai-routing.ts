/**
 * Azure OpenAI wire and transport negotiation primitives.
 *
 * A harness wire protocol and Azure transport are independent dimensions. The
 * candidate order keeps the current classic Chat behavior first, while making
 * native v1 and either protocol bridge available to an automatic router.
 */

import { ConfigurationError } from '@/utils/errors.js';

/** Single source of truth for the Azure api-version used when a profile sets none. */
export const DEFAULT_AZURE_API_VERSION = '2025-04-01-preview';

/** Fallback deployment shown only when the gateway deployment list is unavailable. */
export const DEFAULT_AZURE_FALLBACK_MODEL = 'gpt-5.6-luna-2026-07-09';

export type AzureHarnessWire = 'chat' | 'responses';
export type AzureWire = 'chat' | 'responses';
export type AzureTransport = 'classic' | 'v1';
export type AzureApiMode = 'auto' | AzureTransport;
export type AzureAuthMethod = 'api-key' | 'bearer';

export interface AzureAuthConfig {
  apiKey?: string;
  bearerToken?: string;
  authMethod?: AzureAuthMethod;
}

export interface AzureRouteCandidate {
  harnessWire: AzureHarnessWire;
  azureWire: AzureWire;
  transport: AzureTransport;
  bridged: boolean;
}

export interface AzureRoutingConfig {
  endpoint: string;
  apiKey?: string;
  bearerToken?: string;
  authMethod?: AzureAuthMethod;
  apiVersion: string;
  deployment?: string;
  mode?: AzureApiMode;
}

export function resolveAzureAuthConfig(input: {
  apiKey?: string;
  authMethod?: string;
  bearerToken?: string;
}): AzureAuthConfig {
  if (input.authMethod === 'jwt' || input.authMethod === 'bearer') {
    return { authMethod: 'bearer', bearerToken: input.bearerToken };
  }
  if (input.authMethod === 'api-key') {
    return { authMethod: 'api-key', apiKey: input.apiKey };
  }
  if (input.bearerToken) {
    return { authMethod: 'bearer', bearerToken: input.bearerToken };
  }
  if (input.apiKey) {
    return { authMethod: 'api-key', apiKey: input.apiKey };
  }
  return {};
}

export function getAzureCredentialToken(credentials: unknown): string | undefined {
  if (!credentials || typeof credentials !== 'object' || Array.isArray(credentials)) {
    return undefined;
  }
  const token = (credentials as { token?: unknown }).token;
  return typeof token === 'string' && token.length > 0 ? token : undefined;
}

export interface AzureRequestRoute {
  operation?: string;
  pathDeployment?: string;
  isModelList: boolean;
}

const AUTO_ROUTE_CANDIDATES: Record<AzureHarnessWire, AzureRouteCandidate[]> = {
  chat: [
    { harnessWire: 'chat', azureWire: 'chat', transport: 'classic', bridged: false },
    { harnessWire: 'chat', azureWire: 'chat', transport: 'v1', bridged: false },
    { harnessWire: 'chat', azureWire: 'responses', transport: 'v1', bridged: true },
  ],
  responses: [
    { harnessWire: 'responses', azureWire: 'responses', transport: 'v1', bridged: false },
    { harnessWire: 'responses', azureWire: 'chat', transport: 'v1', bridged: true },
    { harnessWire: 'responses', azureWire: 'chat', transport: 'classic', bridged: true },
  ],
};

/**
 * Return route candidates in preference order for a harness wire protocol.
 *
 * `classic` cannot carry native Responses, and `v1` is the only transport on
 * which the Chat <-> Responses bridge can use the corresponding native route.
 */
export function getAzureRouteCandidates(
  harnessWire: AzureHarnessWire,
  mode: AzureApiMode = 'auto',
): AzureRouteCandidate[] {
  const candidates = AUTO_ROUTE_CANDIDATES[harnessWire];
  if (mode === 'auto') {
    return candidates.map(candidate => ({ ...candidate }));
  }

  return candidates
    .filter(candidate => candidate.transport === mode)
    .map(candidate => ({ ...candidate }));
}

/** Identify the wire protocol spoken by an incoming OpenAI-compatible request. */
export function detectAzureHarnessWire(pathname: string): AzureHarnessWire | undefined {
  const operation = normalizeAzureOperation(pathname.replace(/^\/+/, ''));
  if (operation === 'responses') return 'responses';
  if (operation === 'chat/completions') return 'chat';
  return undefined;
}

const ANTHROPIC_MESSAGES_PATH = /^(?:anthropic\/)?(v1\/messages(?:\/count_tokens)?)$/i;
const ANTHROPIC_MODELS_PATH = /^(?:anthropic\/)?(v1\/models(?:\/[^/]+)?)$/i;

/**
 * Detect a request spoken in the Anthropic Messages wire (e.g. Claude Code).
 *
 * Messages paths are unambiguous. `/v1/models` is shared with the OpenAI wire,
 * so it is treated as Anthropic only when the client sent `anthropic-version`.
 */
export function isAzureAnthropicRequest(
  pathname: string,
  headers: Record<string, string | string[] | undefined> = {},
): boolean {
  const normalized = pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  if (ANTHROPIC_MESSAGES_PATH.test(normalized)) return true;
  return ANTHROPIC_MODELS_PATH.test(normalized) && Boolean(headers['anthropic-version']);
}

/**
 * Build the upstream URL for an Anthropic Messages request.
 *
 * Azure (Microsoft Foundry) serves Claude under `<endpoint>/anthropic/v1/...`,
 * the same way OpenAI routes live under `<endpoint>/openai/...`.
 */
export function buildAzureAnthropicTargetUrl(
  config: Pick<AzureRoutingConfig, 'endpoint'>,
  requestUrl: URL,
): string {
  const target = createAzureEndpointUrl(config.endpoint);
  const normalized = requestUrl.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  const match = normalized.match(ANTHROPIC_MESSAGES_PATH) || normalized.match(ANTHROPIC_MODELS_PATH);
  const operation = match ? match[1] : normalized;
  copyAzureQuery(requestUrl, target);
  target.searchParams.delete('api-version');
  target.pathname = `${getAzureEndpointRoot(target.pathname)}/anthropic/${operation}`;
  return target.toString();
}

/** Apply Azure authentication in the form the Anthropic wire expects. */
export function applyAzureAnthropicAuthHeaders(
  headers: Record<string, string>,
  config: AzureAuthConfig,
): void {
  const authMethod = config.authMethod
    || (config.bearerToken ? 'bearer' : config.apiKey ? 'api-key' : undefined);
  if (!authMethod) return;

  deleteHeader(headers, 'authorization');
  deleteHeader(headers, 'api-key');
  deleteHeader(headers, 'x-api-key');
  deleteHeader(headers, 'cookie');

  if (authMethod === 'bearer' && config.bearerToken) {
    headers.authorization = `Bearer ${config.bearerToken}`;
  }
  if (authMethod === 'api-key' && config.apiKey) {
    headers['x-api-key'] = config.apiKey;
  }
}

/** Resolve an incoming request path without coupling it to one Azure transport. */
export function resolveAzureRequestRoute(pathname: string): AzureRequestRoute {
  const normalized = pathname.replace(/^\/+/, '').replace(/\/+$/, '');
  const deploymentMatch = normalized.match(/^openai\/deployments\/([^/]+)\/(.+)$/i);

  if (deploymentMatch) {
    return {
      operation: normalizeAzureOperation(deploymentMatch[2]),
      pathDeployment: decodeURIComponent(deploymentMatch[1]),
      isModelList: false,
    };
  }

  if (isAzureModelListPath(normalized)) {
    return { isModelList: true };
  }

  return {
    operation: normalizeAzureOperation(normalized),
    isModelList: false,
  };
}

/** Build the upstream URL for one negotiated wire/transport candidate. */
export function buildAzureTargetUrl(
  config: AzureRoutingConfig,
  candidate: AzureRouteCandidate,
  requestUrl: URL,
  deployment: string,
  requestedOperation?: string,
): string {
  const target = createAzureEndpointUrl(config.endpoint);
  copyAzureQuery(requestUrl, target);

  const operation = candidate.azureWire === 'responses'
    ? 'responses'
    : requestedOperation === 'responses' || requestedOperation === 'chat/completions'
      ? 'chat/completions'
      : requestedOperation;

  if (candidate.transport === 'v1') {
    target.searchParams.delete('api-version');
    target.pathname = `${getAzureEndpointRoot(target.pathname)}/openai/v1/${operation || 'chat/completions'}`;
    return target.toString();
  }

  target.pathname = `${getAzureEndpointRoot(target.pathname)}/openai/deployments/${encodeURIComponent(deployment)}/${operation || 'chat/completions'}`;
  target.searchParams.set('api-version', config.apiVersion);
  return target.toString();
}

/** Build the provider-level model list URL for the selected transport. */
export function buildAzureModelListUrl(
  config: AzureRoutingConfig,
  requestUrl: URL,
  transport: AzureTransport = 'classic',
): string {
  const target = createAzureEndpointUrl(config.endpoint);
  copyAzureQuery(requestUrl, target);

  if (transport === 'v1') {
    target.searchParams.delete('api-version');
    target.pathname = `${getAzureEndpointRoot(target.pathname)}/openai/v1/models`;
    return target.toString();
  }

  target.pathname = `${getAzureEndpointRoot(target.pathname)}/openai/deployments`;
  target.searchParams.set('api-version', config.apiVersion);
  return target.toString();
}

/**
 * Candidate model/deployment discovery URLs in preference order:
 * 1. Classic deployments list (returns real deployments + capability descriptors when supported)
 * 2. Azure OpenAI v1 data-plane models list (no api-version)
 * 3. Legacy data-plane models list (with api-version)
 */
export function buildAzureModelListUrls(endpoint: string, apiVersion: string): string[] {
  const root = createAzureEndpointUrl(endpoint);
  const rootPath = getAzureEndpointRoot(root.pathname);

  const deployments = new URL(root.toString());
  deployments.pathname = `${rootPath}/openai/deployments`;
  deployments.search = '';
  deployments.searchParams.set('api-version', apiVersion);

  const v1Models = new URL(root.toString());
  v1Models.pathname = `${rootPath}/openai/v1/models`;
  v1Models.search = '';

  const classicModels = new URL(root.toString());
  classicModels.pathname = `${rootPath}/openai/models`;
  classicModels.search = '';
  classicModels.searchParams.set('api-version', apiVersion);

  return [deployments.toString(), v1Models.toString(), classicModels.toString()];
}

/** Apply Azure authentication and transport-specific version headers. */
export function applyAzureHeaders(
  headers: Record<string, string>,
  config: AzureRoutingConfig,
  transport: AzureTransport,
): void {
  applyAzureAuthHeaders(headers, config);

  if (transport === 'classic') {
    deleteHeader(headers, 'api-version');
    headers['api-version'] = config.apiVersion;
  } else {
    deleteHeader(headers, 'api-version');
  }
}

export function applyAzureAuthHeaders(
  headers: Record<string, string>,
  config: AzureAuthConfig,
): void {
  const authMethod = config.authMethod
    || (config.bearerToken ? 'bearer' : config.apiKey ? 'api-key' : undefined);
  if (!authMethod) return;

  deleteHeader(headers, 'authorization');
  deleteHeader(headers, 'api-key');
  deleteHeader(headers, 'x-api-key');
  deleteHeader(headers, 'cookie');

  if (authMethod === 'bearer' && config.bearerToken) {
    headers.authorization = `Bearer ${config.bearerToken}`;
  }
  if (authMethod === 'api-key' && config.apiKey) {
    headers['api-key'] = config.apiKey;
  }
}

function normalizeAzureOperation(pathname: string): string | undefined {
  const operation = pathname.replace(/^openai\/v1\//i, '').replace(/^v1\//i, '');
  return new Set([
    'chat/completions',
    'completions',
    'responses',
    'embeddings',
    'images/generations',
    'audio/transcriptions',
    'audio/speech',
  ]).has(operation)
    ? operation
    : undefined;
}

function isAzureModelListPath(pathname: string): boolean {
  return /^(?:openai\/)?(?:v1\/)?models$/i.test(pathname)
    || /^openai\/(?:models|deployments)$/i.test(pathname);
}

function createAzureEndpointUrl(endpoint: string): URL {
  let target: URL;
  try {
    target = new URL(endpoint);
  } catch {
    throw new ConfigurationError(`Invalid Azure OpenAI endpoint: ${endpoint}`);
  }

  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new ConfigurationError('Azure OpenAI endpoint must use http or https.');
  }

  return target;
}

function getAzureEndpointRoot(pathname: string): string {
  const normalized = pathname.replace(/\/+$/, '');
  for (const suffix of ['/openai/v1', '/openai', '/v1']) {
    if (normalized.endsWith(suffix)) {
      return normalized.slice(0, -suffix.length);
    }
  }
  return normalized;
}

function copyAzureQuery(source: URL, target: URL): void {
  for (const [key, value] of source.searchParams) {
    target.searchParams.set(key, value);
  }
}

function deleteHeader(headers: Record<string, string>, name: string): void {
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === name) delete headers[key];
  }
}
