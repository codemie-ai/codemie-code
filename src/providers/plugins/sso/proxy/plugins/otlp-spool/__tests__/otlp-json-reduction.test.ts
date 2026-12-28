import { describe, expect, it } from 'vitest';
import { reduceOtlpJsonRecord } from '../otlp-json-reduction.js';

describe('reduceOtlpJsonRecord free text outside KeyValue nodes (CR-004)', () => {
  it('replaces description, status message, severity text, a string body and a free-text span name', () => {
    const record = JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ scope: { name: 'client.scope' }, spans: [{
        name: 'secret client plan', status: { message: 'failed for acme' }, events: [{ name: 'tool_use', attributes: [] }],
      }] }] }],
      resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'claude_code.token.usage', description: 'free text here' }] }] }],
      logRecords: [{ body: 'raw prompt text', severityText: 'INFO and secret' }],
    });
    const out = reduceOtlpJsonRecord(record) as string;
    expect(out).not.toContain('secret');
    expect(out).not.toContain('acme');
    expect(out).not.toContain('free text');
    expect(out).not.toContain('raw prompt');
    expect(out).toContain('claude_code.token.usage');
    expect(out).toContain('tool_use');
    expect(out).toContain('client.scope');
  });
});

describe('reduceOtlpJsonRecord replaces unknown strings by default (CR-021)', () => {
  it('replaces a string field the exporter adds later but keeps ids, timestamps and units', () => {
    const record = JSON.stringify({
      resourceSpans: [{ scopeSpans: [{ spans: [{
        traceId: '0af7651916cd43dd8448eb211c80319c', spanId: 'b7ad6b7169203331', startTimeUnixNano: '1700000000000000000',
        futureNote: 'summary of the acme migration', traceState: 'vendor=acme-secret',
      }] }] }],
      resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'claude_code.token.usage', unit: 'tokens' }] }] }],
    });
    const out = reduceOtlpJsonRecord(record) as string;
    expect(out).not.toContain('acme');
    expect(out).toContain('0af7651916cd43dd8448eb211c80319c');
    expect(out).toContain('1700000000000000000');
    expect(out).toContain('"unit":"tokens"');
    expect(out).toContain('REDACTED:FUTURE-NOTE');
  });

  it('replaces a structural field that holds prose instead of an id', () => {
    const out = reduceOtlpJsonRecord(JSON.stringify({ spans: [{ spanId: 'the acme plan is to migrate' }] })) as string;
    expect(out).not.toContain('acme');
    expect(out).toContain('REDACTED:SPAN-ID');
  });
});

describe('native attributes keep command, skill and agent names (CR-022)', () => {
  it('keeps names on the attribute keep-list and redacts an unlisted attribute', () => {
    const attr = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const out = reduceOtlpJsonRecord(JSON.stringify({
      logRecords: [{ attributes: [attr('skill_name', 'commit'), attr('command_name', 'review-pr'), attr('prompt', 'private text')] }],
    })) as string;
    expect(out).toContain('commit');
    expect(out).toContain('review-pr');
    expect(out).not.toContain('private text');
  });
});

describe('native attributes keep the ids the backend joins on', () => {
  it('keeps prompt, request and tool-use ids, query source, and skill and agent names; still redacts free text', () => {
    const attr = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const out = reduceOtlpJsonRecord(JSON.stringify({
      logRecords: [{ attributes: [
        attr('prompt.id', 'P-1a2b'), attr('request_id', 'req_01abc'), attr('query_source', 'repl_main_thread'),
        attr('tool_use_id', 'toolu_01xyz'), attr('skill.name', 'commit'), attr('agent.name', 'Explore'),
        attr('prompt', 'private text'),
      ] }],
    })) as string;
    for (const kept of ['P-1a2b', 'req_01abc', 'repl_main_thread', 'toolu_01xyz', 'commit', 'Explore']) {
      expect(out).toContain(kept);
    }
    expect(out).not.toContain('REDACTED:PROMPT.ID');
    expect(out).not.toContain('private text');
  });

  it('keeps the compaction source, speed, trigger and subagent id the backend reads', () => {
    const attr = (key: string, v: string) => ({ key, value: { stringValue: v } });
    const out = reduceOtlpJsonRecord(JSON.stringify({
      logRecords: [{ attributes: [
        attr('query_source_safe', 'compact'), attr('speed', 'fast'), attr('trigger', 'auto'), attr('agent_id', 'a1b2c3'),
      ] }],
    })) as string;
    for (const kept of ['"compact"', '"fast"', '"auto"', '"a1b2c3"']) expect(out).toContain(kept);
    expect(out).not.toContain('REDACTED');
  });
});

describe('native names the model writes (EPMCDME-19112)', () => {
  const reduceAttrs = (attrs: Record<string, string>): Record<string, string> => {
    const attributes = Object.entries(attrs).map(([key, v]) => ({ key, value: { stringValue: v } }));
    const out = JSON.parse(reduceOtlpJsonRecord(JSON.stringify({ spans: [{ attributes }] })) as string) as {
      spans: { attributes: { key: string; value: { stringValue: string } }[] }[];
    };
    return Object.fromEntries(out.spans[0].attributes.map((a) => [a.key, a.value.stringValue]));
  };

  it('replaces free text in subagent_type and skill_name, also inside tool_parameters', () => {
    const out = reduceAttrs({
      subagent_type: 'inspect the HIDDEN budget',
      skill_name: 'review the HIDDEN contract',
      tool_parameters: JSON.stringify({ skill_name: 'review the HIDDEN contract', mcp_tool_name: 'search' }),
    });
    expect(out).toEqual({
      subagent_type: 'REDACTED:SUBAGENT-TYPE',
      skill_name: 'REDACTED:SKILL-NAME',
      tool_parameters: JSON.stringify({ skill_name: 'REDACTED:SKILL-NAME', mcp_tool_name: 'search' }),
    });
  });

  it('keeps identifier-like names, and the names Claude Code writes for what really ran', () => {
    const attrs = {
      subagent_type: 'sdlc-factory:plan-writer', skill_name: '', tool_parameters: JSON.stringify({ skill_name: 'codemie:msgraph' }),
      'skill.name': 'my skill', 'agent.name': 'my reviewer', agent_type: 'my reviewer',
    };
    expect(reduceAttrs(attrs)).toEqual(attrs);
  });
});
