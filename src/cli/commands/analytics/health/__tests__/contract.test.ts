import { describe, it, expect } from 'vitest';
import {
  PROXY_REASONS,
  DELIVERY_REASONS_CONTRACT,
  LOCAL_SYNC_REASONS,
  FIX_TABLE,
  fixFor,
  worstLevel,
  serializeHealth,
  connectorForAgent,
  type HealthResult,
} from '../contract.js';
import { CLAUDE_CODE_OTLP_AGENT_NAME } from '@/agents/plugins/claude-code-otlp/claude-code-otlp.constants.js';
import { COPILOT_CLI_OTLP_AGENT_NAME } from '@/agents/plugins/copilot-cli-otlp/copilot-cli-otlp.constants.js';
import { COPILOT_CLI_AGENT_NAME } from '@/agents/plugins/copilot-cli/copilot-cli.constants.js';

const CLAUDE = CLAUDE_CODE_OTLP_AGENT_NAME;
const COPILOT = COPILOT_CLI_OTLP_AGENT_NAME;

function result(signals: HealthResult['signals'], extra: Partial<HealthResult> = {}): HealthResult {
  return { schema: 1, scope: 'machine', mode: 'otel', state: 'collected', level: 'ok', reason: 'ok', signals, ...extra };
}

describe('worstLevel', () => {
  it('orders error > warn > unknown > ok', () => {
    expect(worstLevel(['ok', 'unknown', 'warn'])).toBe('warn');
    expect(worstLevel(['ok', 'unknown'])).toBe('unknown');
    expect(worstLevel(['warn', 'error'])).toBe('error');
  });
  it('is ok for no levels', () => {
    expect(worstLevel([])).toBe('ok');
  });
});

describe('serializeHealth', () => {
  it('closes free-text reasons to other', () => {
    const out = serializeHealth(result([{ signal: 'proxy', level: 'error', reason: 'ECONNREFUSED 127.0.0.1:4000' }]));
    expect(out.signals[0].reason).toBe('other');
  });
  it('replaces a free-form fix command by the table entry or drops it', () => {
    const out = serializeHealth(
      result([{ signal: 'proxy', level: 'error', reason: 'down', fix: { text: 'x', command: 'open https://x/login' } }])
    );
    expect(out.signals[0].fix).toEqual(FIX_TABLE.down);
    const other = serializeHealth(
      result([{ signal: 'proxy', level: 'error', reason: 'weird', fix: { text: 'x', command: 'open https://x/login' } }])
    );
    expect(other.signals[0].fix).toBeUndefined();
  });
  it('keeps every vocabulary word and drops unknown fields', () => {
    for (const reason of PROXY_REASONS) {
      expect(serializeHealth(result([{ signal: 'proxy', level: 'ok', reason }])).signals[0].reason).toBe(reason);
    }
    for (const reason of DELIVERY_REASONS_CONTRACT) {
      expect(serializeHealth(result([{ signal: 'otel-delivery', level: 'ok', reason }])).signals[0].reason).toBe(reason);
    }
    for (const reason of LOCAL_SYNC_REASONS) {
      expect(serializeHealth(result([{ signal: 'local-sync', level: 'ok', reason }])).signals[0].reason).toBe(reason);
    }
    const dirty = { ...result([]), secret: 'token' } as HealthResult;
    expect(serializeHealth(dirty)).not.toHaveProperty('secret');
  });
  it('does not let a signal reason of one signal pass for another', () => {
    const out = serializeHealth(result([{ signal: 'proxy', level: 'ok', reason: 'stale' }]));
    expect(out.signals[0].reason).toBe('other');
  });
  it('has no proxy reason that no grader produces', () => {
    for (const reason of ['upstream_error', 'unchecked']) {
      expect(PROXY_REASONS).not.toContain(reason);
      expect(serializeHealth(result([{ signal: 'proxy', level: 'error', reason }])).signals[0].reason).toBe('other');
    }
  });
  it('closes the top-level reason to the top vocabulary or a signal reason', () => {
    const out = serializeHealth(
      result([{ signal: 'proxy', level: 'error', reason: 'down' }], { level: 'error', reason: 'boom at /home/x' })
    );
    expect(out.reason).toBe('other');
    expect(serializeHealth(result([], { reason: 'collection_disabled' })).reason).toBe('collection_disabled');
  });
});

describe('fixFor', () => {
  it('names a connector-specific hooks fix', () => {
    const a = fixFor('hooks_not_installed', CLAUDE);
    const b = fixFor('hooks_not_installed', COPILOT);
    expect(a?.command).toContain('codemie proxy connect');
    expect(a).not.toEqual(b);
  });
  it('has no hooks fix without a connector', () => {
    expect(fixFor('hooks_not_installed')).toBeUndefined();
  });
  it('has no fix for reasons the user must decide', () => {
    for (const r of ['collection_disabled', 'project_excluded', 'not_configured']) expect(fixFor(r)).toBeUndefined();
  });
  it('only holds literal codemie commands', () => {
    for (const fix of Object.values(FIX_TABLE)) if (fix.command) expect(fix.command).toMatch(/^codemie [\w -]+$/);
  });
});

describe('connectorForAgent', () => {
  it('maps agent names to analytics connectors', () => {
    expect(connectorForAgent('claude')).toBe(CLAUDE);
    expect(connectorForAgent(COPILOT_CLI_AGENT_NAME)).toBe(COPILOT);
    expect(connectorForAgent('gemini')).toBeUndefined();
    expect(connectorForAgent(undefined)).toBeUndefined();
  });
});
