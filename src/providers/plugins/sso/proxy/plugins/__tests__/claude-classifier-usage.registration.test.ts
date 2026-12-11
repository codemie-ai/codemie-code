/**
 * Tests that ClaudeClassifierUsagePlugin is registered with the correct priority
 * and in the right position relative to other plugins.
 * @group unit
 */

import { describe, it, expect } from 'vitest';
import { getPluginRegistry } from '../index.js';
import { ClaudeClassifierUsagePlugin } from '../claude-classifier-usage.plugin.js';

describe('ClaudeClassifierUsagePlugin registration', () => {
  it('is registered with priority 56', () => {
    const plugins = getPluginRegistry().getAll();
    const found = plugins.find((p) => p.id === new ClaudeClassifierUsagePlugin().id);
    expect(found).toBeDefined();
    expect(found?.priority).toBe(56);
  });

  it('is positioned after RoutingHeaderInjectorPlugin (55) and before SSOSessionSyncPlugin (100)', () => {
    const plugins = getPluginRegistry().getAll();
    const classifierPlugin = plugins.find((p) => p.id === new ClaudeClassifierUsagePlugin().id);
    const routingPlugin = plugins.find((p) => p.priority === 55);
    const sessionSyncPlugin = plugins.find((p) => p.priority === 100);

    expect(classifierPlugin).toBeDefined();
    expect(routingPlugin).toBeDefined();
    expect(sessionSyncPlugin).toBeDefined();

    expect(routingPlugin!.priority).toBeLessThan(classifierPlugin!.priority);
    expect(classifierPlugin!.priority).toBeLessThan(sessionSyncPlugin!.priority);
  });
});
