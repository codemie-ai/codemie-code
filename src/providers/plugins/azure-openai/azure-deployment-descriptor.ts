/**
 * Optional extended deployment metadata discovered in an OpenAI-compatible
 * model/deployment response. Missing fields remain unknown; they are never
 * converted into unsupported capabilities or synthetic limits.
 */

export interface AzureDeploymentDescriptor {
  apiModes?: {
    chat?: boolean;
    responses?: boolean;
  };
  capabilities?: {
    shellType?: 'shell_command';
    tools?: boolean;
    parallelToolCalls?: boolean;
    reasoning?: boolean;
    reasoningSummaries?: boolean;
    defaultReasoningSummary?: 'none';
    supportVerbosity?: boolean;
    defaultVerbosity?: 'medium';
    truncationPolicy?: { mode: 'tokens'; limit: number };
    vision?: boolean;
    applyPatchToolType?: 'freeform';
    webSearchToolType?: 'text_and_image';
    supportsImageDetailOriginal?: boolean;
    experimentalSupportedTools?: string[];
    supportsSearchTool?: boolean;
  };
  limits?: {
    contextWindow?: number;
    maxContextWindow?: number;
    maxInputTokens?: number;
    maxOutputTokens?: number;
  };
  pricing?: {
    input?: number;
    output?: number;
  };
  inputModalities?: string[];
  reasoningEfforts?: string[];
}

export type AzureSupportState = 'supported' | 'unsupported' | 'unknown';

export interface AzureDeploymentProtocolSupport {
  chat: AzureSupportState;
  responses: AzureSupportState;
}

export type AzureDeploymentWirePreference = 'chat' | 'responses' | 'unknown';

export function getAzureDeploymentProtocolSupport(
  descriptor?: AzureDeploymentDescriptor,
): AzureDeploymentProtocolSupport {
  return {
    chat: toSupportState(descriptor?.apiModes?.chat),
    responses: toSupportState(descriptor?.apiModes?.responses),
  };
}

export function getAzureDeploymentWirePreference(
  descriptor?: AzureDeploymentDescriptor,
): AzureDeploymentWirePreference {
  const support = getAzureDeploymentProtocolSupport(descriptor);
  if (support.responses === 'supported' && support.chat === 'unsupported') {
    return 'responses';
  }
  if (support.chat === 'supported' && support.responses === 'unsupported') {
    return 'chat';
  }
  return 'unknown';
}

export function extractAzureDeploymentDescriptor(
  value: Record<string, unknown>,
): AzureDeploymentDescriptor | undefined {
  const features = asRecord(value.features) || asRecord(value.capabilities);
  const limits = asRecord(value.limits);
  const pricing = asRecord(value.pricing) || asRecord(value.cost);
  if (!features && !limits && !pricing) return undefined;

  const apiModes = compactRecord({
    chat: readBoolean(features, ['chat_completion', 'chatCompletion', 'chat']),
    responses: readBoolean(features, ['responses_api', 'responsesApi', 'responses']),
  });
  const capabilities = compactRecord({
    shellType: readLiteral(features, ['shell_type', 'shellType'], 'shell_command'),
    tools: readBoolean(features, ['tools']),
    parallelToolCalls: readBoolean(features, ['parallel_tool_calls', 'parallelToolCalls']),
    reasoning: readBoolean(features, ['reasoning']),
    reasoningSummaries: readBoolean(features, ['reasoning_summaries', 'reasoningSummaries']),
    defaultReasoningSummary: readLiteral(features, ['default_reasoning_summary', 'defaultReasoningSummary'], 'none'),
    supportVerbosity: readBoolean(features, ['support_verbosity', 'supportVerbosity']),
    defaultVerbosity: readLiteral(features, ['default_verbosity', 'defaultVerbosity'], 'medium'),
    truncationPolicy: readTruncationPolicy(features),
    vision: readBoolean(features, ['vision', 'multimodal']),
    applyPatchToolType: readLiteral(features, ['apply_patch_tool_type', 'applyPatchToolType'], 'freeform'),
    webSearchToolType: readLiteral(features, ['web_search_tool_type', 'webSearchToolType'], 'text_and_image'),
    supportsImageDetailOriginal: readBoolean(features, ['supports_image_detail_original', 'supportsImageDetailOriginal']),
    experimentalSupportedTools: readStringArray(features?.experimental_supported_tools)
      || readStringArray(features?.experimentalSupportedTools),
    supportsSearchTool: readBoolean(features, ['supports_search_tool', 'supportsSearchTool']),
  });
  const normalizedLimits = compactRecord({
    contextWindow: readNumber(limits, ['context_window', 'contextWindow']),
    maxContextWindow: readNumber(limits, ['max_context_window', 'maxContextWindow']),
    maxInputTokens: readNumber(limits, ['max_prompt_tokens', 'maxPromptTokens', 'max_input_tokens', 'maxInputTokens']),
    maxOutputTokens: readNumber(limits, ['max_completion_tokens', 'maxCompletionTokens', 'max_output_tokens', 'maxOutputTokens']),
  });
  const normalizedPricing = compactRecord({
    input: readNumber(pricing, ['input', 'prompt']),
    output: readNumber(pricing, ['output', 'completion']),
  });
  const inputModalities = readStringArray(value.input_modalities)
    || readStringArray(value.inputModalities)
    || modalitiesFromAttachmentTypes(readStringArray(value.input_attachment_types)
      || readStringArray(value.inputAttachmentTypes));
  const reasoningEfforts = readStringArray(features?.reasoning_efforts)
    || readStringArray(features?.reasoningEfforts);

  const descriptor: AzureDeploymentDescriptor = {};
  if (hasDefinedValue(apiModes)) descriptor.apiModes = apiModes;
  if (hasDefinedValue(capabilities)) descriptor.capabilities = capabilities;
  if (hasDefinedValue(normalizedLimits)) descriptor.limits = normalizedLimits;
  if (hasDefinedValue(normalizedPricing)) descriptor.pricing = normalizedPricing;
  if (inputModalities) descriptor.inputModalities = inputModalities;
  if (reasoningEfforts) descriptor.reasoningEfforts = reasoningEfforts;

  return Object.keys(descriptor).length > 0 ? descriptor : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readBoolean(
  value: Record<string, unknown> | undefined,
  keys: string[],
): boolean | undefined {
  if (!value) return undefined;
  for (const key of keys) {
    if (typeof value[key] === 'boolean') return value[key];
  }
  return undefined;
}

function readLiteral<T extends string>(
  value: Record<string, unknown> | undefined,
  keys: string[],
  expected: T,
): T | undefined {
  if (!value) return undefined;
  return keys.some(key => value[key] === expected) ? expected : undefined;
}

function readNumber(
  value: Record<string, unknown> | undefined,
  keys: string[],
): number | undefined {
  if (!value) return undefined;
  for (const key of keys) {
    const candidate = value[key];
    const number = typeof candidate === 'number'
      ? candidate
      : typeof candidate === 'string' && candidate.trim() !== ''
        ? Number(candidate)
        : NaN;
    if (Number.isFinite(number) && number >= 0) return number;
  }
  return undefined;
}

function readStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const result = value.filter((item): item is string => typeof item === 'string' && item.length > 0);
  return result;
}

/**
 * The gateway publishes accepted attachment MIME types (image wildcard, text wildcard, any-type wildcard)
 * instead of a modality list. An empty list is a published "no attachments"; absent stays unknown.
 */
function modalitiesFromAttachmentTypes(types: string[] | undefined): string[] | undefined {
  if (!types) return undefined;
  const acceptsImage = types.some(type => type === '*/*' || type.toLowerCase().startsWith('image/'));
  return acceptsImage ? ['text', 'image'] : ['text'];
}

function hasDefinedValue(value: Record<string, unknown>): boolean {
  return Object.values(value).some(item => item !== undefined);
}

function compactRecord(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined));
}

function readTruncationPolicy(
  value: Record<string, unknown> | undefined,
): { mode: 'tokens'; limit: number } | undefined {
  const policy = asRecord(value?.truncation_policy) || asRecord(value?.truncationPolicy);
  if (policy?.mode !== 'tokens') return undefined;
  const limit = readNumber(policy, ['limit']);
  return limit === undefined ? undefined : { mode: 'tokens', limit };
}

function toSupportState(value: boolean | undefined): AzureSupportState {
  if (value === true) return 'supported';
  if (value === false) return 'unsupported';
  return 'unknown';
}
