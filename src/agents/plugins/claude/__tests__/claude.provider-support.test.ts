import { describe, expect, it } from 'vitest';
import { ClaudePluginMetadata } from '../claude.plugin.js';

describe('ClaudePluginMetadata', () => {
  it('supports anthropic-subscription provider', () => {
    expect(ClaudePluginMetadata.supportedProviders).toContain('anthropic-subscription');
  });

  it('supports native Anthropic wire through azure-openai provider routing', () => {
    expect(ClaudePluginMetadata.supportedProviders).toContain('azure-openai');
  });
});
