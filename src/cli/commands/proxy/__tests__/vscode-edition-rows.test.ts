/**
 * Round trip of the two VS Code extension rows: the disconnect command each row names removes that row's own route.
 * @group unit
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DaemonState } from '../daemon-manager.js';

let root = '';

vi.mock('../connectors/vscode.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/vscode.js')>()),
  getVsCodeProductDir: vi.fn((insiders: boolean) => join(root, insiders ? 'Code - Insiders' : 'Code')),
}));

vi.mock('../daemon-manager.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../daemon-manager.js')>()),
  readState: vi.fn(async () => null),
}));

vi.mock('../connectors/claude-code-otlp.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../connectors/claude-code-otlp.js')>()),
  hasClaudeCodeOtlpHooks: vi.fn(async () => true),
}));

const state = { port: 4001, gatewayKey: 'codemie-proxy' } as DaemonState;

describe('VS Code edition rows', () => {
  beforeEach(async () => {
    vi.resetModules();
    root = await mkdtemp(join(tmpdir(), 'codemie-vscode-edition-rows-'));
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it('each row\'s disconnect command removes the route of its own edition only', async () => {
    const { mkdir } = await import('node:fs/promises');
    await mkdir(join(root, 'Code'), { recursive: true });
    await mkdir(join(root, 'Code - Insiders'), { recursive: true });
    const { writeVsCodeClaudeCodeConfigAtPath } = await import('../connectors/vscode-claude-code.js');
    await writeVsCodeClaudeCodeConfigAtPath(join(root, 'Code', 'User', 'settings.json'), 'http://127.0.0.1:4001', 'codemie-proxy');
    await writeVsCodeClaudeCodeConfigAtPath(join(root, 'Code - Insiders', 'User', 'settings.json'), 'http://127.0.0.1:4001', 'codemie-proxy');
    const { collectAnalyticsClients } = await import('../analytics-clients.js');
    const { disconnectVsCodeClaudeCode } = await import('../disconnect-orchestrator.js');
    const routed = async (client: string): Promise<boolean | undefined> =>
      (await collectAnalyticsClients(state)).find((row) => row.client === client)?.routed;

    expect(await routed('vscode-claude-code')).toBe(true);
    expect(await routed('vscode-claude-code-insiders')).toBe(true);

    // The stable row names `--vscode-claude-code`: it clears the stable route and leaves Insiders routed.
    await disconnectVsCodeClaudeCode(false);
    expect(await routed('vscode-claude-code')).toBe(false);
    expect(await routed('vscode-claude-code-insiders')).toBe(true);

    // The Insiders row names `--vscode-claude-code --insiders`.
    await disconnectVsCodeClaudeCode(true);
    expect(await routed('vscode-claude-code-insiders')).toBe(false);
    expect(existsSync(join(root, 'Code - Insiders'))).toBe(true);
  });
});
