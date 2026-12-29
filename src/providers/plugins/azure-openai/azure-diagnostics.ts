/**
 * Azure OpenAI proxy diagnostics: the metadata keys the Azure proxy plugins set on a request
 * context that are worth showing in the proxy logs. One list, shared by every logging site.
 */

export const AZURE_DIAGNOSTIC_KEYS = [
  'azureOperation',
  'azureHarnessWire',
  'azureWire',
  'azureTransport',
  'azureBridged',
  'azureWirePolicy',
  'azureWirePolicyRemoved',
  'azureWirePolicyDetails',
  'azureDeployment',
  'azureReasoningEffortDropped',
  'azureReasoningEffortRetried',
  'azureTokenParameterRetried',
  'azureConversionUnsupportedFields',
  'azureConversionUnavailableTools',
  'azureUnsupportedFields',
  'azureRouteFallback',
  'azureRouteDecision',
  'azureRouteFallbackFrom',
  'azureRouteFallbackTo',
  'azureAnthropicUnsupported',
  'azureAnthropicDeployment',
  'azureWireDegraded',
  'azurePolicyDegraded',
  'azureBridgeDegraded',
  'azureBridgeDegradedEvents'
] as const;

/** The Azure diagnostics present in `metadata`, or undefined when there are none. */
export function pickAzureDiagnostics(metadata: Record<string, unknown>): Record<string, unknown> | undefined {
  const diagnostics: Record<string, unknown> = {};
  for (const key of AZURE_DIAGNOSTIC_KEYS) {
    if (metadata[key] !== undefined) diagnostics[key] = metadata[key];
  }
  return Object.keys(diagnostics).length > 0 ? diagnostics : undefined;
}
