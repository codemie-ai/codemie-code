import { describe, it, expect } from 'vitest';
import {
  buildTicketEvidence,
  CASE_INSENSITIVE_TICKET_KEY_RE,
  classifyShellCommand,
  extractKeys,
  extractMrUrls,
  extractPromptMarkers,
  isGhCommand,
  isJiraReadTool,
  isJiraToolName,
  isJiraWriteTool,
} from '../ticket-evidence.js';

describe('extractKeys', () => {
  it('upper-cases the case-insensitive form and dedupes keys in first-seen order', () => {
    expect(extractKeys('see au-12, AU-12 and Abc-7', CASE_INSENSITIVE_TICKET_KEY_RE)).toEqual(['AU-12', 'ABC-7']);
  });

  it('matches only UPPER-CASE keys by default', () => {
    expect(extractKeys('see au-12, AU-13 and AU-13')).toEqual(['AU-13']);
  });

  it('ignores model, encoding and hash noise', () => {
    expect(extractKeys('gpt-4 utf-8 ubuntu-22 sha-256 GPT-4 UTF-8 SHA-256 CVE-2024-1234 ISO-8859')).toEqual([]);
  });
  it('ignores a zero number, in-word noise and bare project names', () => {
    expect(extractKeys('X-0 and fooAU-12x and project = AU')).toEqual([]);
  });

  it('caps huge input instead of scanning it all', () => {
    const text = `${'a '.repeat(40_000)} AU-9`;
    expect(extractKeys(text)).toEqual([]);
  });
});

describe('extractPromptMarkers', () => {
  it('reads all three marker forms', () => {
    expect(extractPromptMarkers('[ticket: au-1] do it')).toEqual(['AU-1']);
    expect(extractPromptMarkers('/ticket AU-2 fix')).toEqual(['AU-2']);
    expect(extractPromptMarkers('please, ticket: AU-3')).toEqual(['AU-3']);
  });

  it('does not treat a plain mention as a marker', () => {
    expect(extractPromptMarkers('related to AU-4')).toEqual([]);
  });
});

describe('extractMrUrls', () => {
  it('finds GitHub and GitLab URLs without query or fragment', () => {
    const text = 'a https://github.com/o/r/pull/12?x=1#c and https://gitlab.com/g/s/p/-/merge_requests/34/diffs';
    expect(extractMrUrls(text)).toEqual([
      'https://github.com/o/r/pull/12',
      'https://gitlab.com/g/s/p/-/merge_requests/34',
    ]);
  });

  it('never keeps credentials from the URL userinfo', () => {
    const urls = extractMrUrls('https://user:ghp_SECRET@github.com/o/r/pull/12 and https://tok@gitlab.com/g/p/-/merge_requests/3?x=1');
    expect(urls).toEqual(['https://github.com/o/r/pull/12', 'https://gitlab.com/g/p/-/merge_requests/3']);
    expect(urls.join('')).not.toMatch(/ghp_SECRET|tok@/);
  });

  it('drops an over-long URL', () => {
    expect(extractMrUrls(`https://github.com/${'a'.repeat(600)}/pull/1`)).toEqual([]);
  });
});

describe('isGhCommand', () => {
  it('matches gh/glab alone or as a segment of a compound command', () => {
    expect(isGhCommand('gh pr create')).toBe(true);
    expect(isGhCommand('cd x && gh pr create')).toBe(true);
    expect(isGhCommand('echo a; glab mr create')).toBe(true);
    expect(isGhCommand('echo ghost')).toBe(false);
  });
});

describe('isJiraToolName', () => {
  it('matches Jira issue tools including the MCP server prefix', () => {
    for (const name of ['getJiraIssue', 'atlassian-getJiraIssue', 'atlassian-transitionJiraIssue', 'atlassian-addOrEditJiraIssueComment']) {
      expect(isJiraToolName(name)).toBe(true);
    }
    expect(isJiraToolName('atlassian-searchJiraIssuesUsingJql')).toBe(false);
    expect(isJiraToolName('powershell')).toBe(false);
  });
});

describe('isJiraWriteTool / isJiraReadTool', () => {
  it('takes a create marker from the result, not the arguments', () => {
    const evidence = buildTicketEvidence({
      prompts: [],
      toolCalls: [{
        name: 'atlassian-createJiraIssue',
        arguments: { projectKey: 'AU', parent: 'AU-23724', summary: 'x' },
        output: '{"id":"1","key":"AU-26252","self":"https://j/rest/api/3/issue/1"}',
      }],
      turnBranches: [],
    });
    expect(evidence.cliMarkers).toEqual(['AU-26252']);
    expect(evidence.cliMentions).toEqual(['AU-23724']);
  });

  it('takes an edit marker only from the target argument', () => {
    const evidence = buildTicketEvidence({
      prompts: [],
      toolCalls: [{
        name: 'atlassian-editJiraIssue',
        arguments: { issueIdOrKey: 'AU-5', fields: { parent: { key: 'AU-23724' }, description: 'see AU-8' } },
      }],
      turnBranches: [],
    });
    expect(evidence.cliMarkers).toEqual(['AU-5']);
    expect(evidence.cliMentions).toEqual(['AU-23724', 'AU-8']);
  });

  it('separates write tools from read tools', () => {
    for (const name of ['atlassian-transitionJiraIssue', 'editJiraIssue', 'atlassian-addOrEditJiraIssueComment', 'createJiraIssue']) {
      expect(isJiraWriteTool(name)).toBe(true);
      expect(isJiraReadTool(name)).toBe(false);
    }
    for (const name of ['atlassian-getJiraIssue', 'atlassian-listJiraIssueComments', 'atlassian-searchJiraIssuesUsingJql']) {
      expect(isJiraReadTool(name)).toBe(true);
      expect(isJiraWriteTool(name)).toBe(false);
    }
  });

  it('puts read-tool keys in cliMentions and keeps chronological marker order', () => {
    const evidence = buildTicketEvidence({
      prompts: [],
      toolCalls: [
        { name: 'atlassian-getJiraIssue', arguments: { issueIdOrKey: 'AU-1' } },
        { name: 'atlassian-listJiraIssueComments', arguments: { issueIdOrKey: 'AU-2' } },
        { name: 'atlassian-editJiraIssue', arguments: { issueIdOrKey: 'AU-9' } },
        { name: 'bash', command: 'git switch -c feature/AU-3' },
        { name: 'atlassian-transitionJiraIssue', arguments: { issueIdOrKey: 'AU-9' } },
      ],
      turnBranches: [],
    });
    expect(evidence.cliMarkers).toEqual(['AU-9', 'AU-3']);
    expect(evidence.cliMentions).toEqual(['AU-1', 'AU-2']);
  });
});

describe('classifyShellCommand', () => {
  it('detects branch-creating commands only', () => {
    expect(classifyShellCommand('git checkout -b feature/AU-1')).toBe('branch');
    expect(classifyShellCommand('git switch -c feature/AU-1')).toBe('branch');
    expect(classifyShellCommand('git branch feature/AU-1')).toBe('branch');
    expect(classifyShellCommand('git branch --show-current')).toBe('other');
    expect(classifyShellCommand('git commit -m "AU-1"')).toBe('other');
    expect(classifyShellCommand('git branch | grep AU-1')).toBe('other');
  });

  it('takes markers only from the branch-creating segment of a compound command', () => {
    const evidence = buildTicketEvidence({
      prompts: [],
      toolCalls: [{ name: 'bash', command: 'git checkout -b feature/AU-1 && git commit -m "AU-2"' }],
      turnBranches: [],
    });
    expect(evidence.cliMarkers).toEqual(['AU-1']);
    expect(evidence.cliMentions).toEqual(['AU-2']);
  });

  it('captures PR URLs from gh after a compound prefix', () => {
    const evidence = buildTicketEvidence({
      prompts: [],
      toolCalls: [{ name: 'bash', command: 'cd x && gh pr create', output: 'https://github.com/o/r/pull/5' }],
      turnBranches: [],
    });
    expect(evidence.promptMrUrls).toEqual(['https://github.com/o/r/pull/5']);
  });
});

describe('buildTicketEvidence', () => {
  it('returns empty evidence for empty input', () => {
    expect(buildTicketEvidence({ prompts: [], toolCalls: [], turnBranches: [] })).toEqual({
      promptMarkers: [], promptMentions: [], cliMarkers: [], cliMentions: [], promptMrUrls: [], branches: [],
    });
  });

  it('splits markers from mentions across prompts and tool calls', () => {
    const evidence = buildTicketEvidence({
      prompts: ['[ticket: AU-1] start, also AU-2'],
      toolCalls: [
        { name: 'atlassian-getJiraIssue', arguments: { issueIdOrKey: 'au-3', jql: 'project = AU' } },
        { name: 'atlassian-transitionJiraIssue', arguments: { issueIdOrKey: 'au-7' } },
        { name: 'powershell', command: 'git checkout -b feature/AU-4' },
        { name: 'powershell', command: 'git commit -m "AU-5 fix"' },
        { name: 'powershell', command: 'gh pr create --title AU-6', output: 'https://github.com/o/r/pull/9\n' },
        { name: 'powershell', command: 'echo done', output: 'https://github.com/o/r/pull/10' },
      ],
      turnBranches: ['main', 'feature/AU-4', 'feature/AU-4'],
    });

    expect(evidence.promptMarkers).toEqual(['AU-1']);
    expect(evidence.promptMentions).toEqual(['AU-1', 'AU-2']);
    expect(evidence.cliMarkers).toEqual(['AU-7', 'AU-4']);
    expect(evidence.cliMentions).toEqual(['AU-3', 'AU-5', 'AU-6']);
    expect(evidence.promptMrUrls).toEqual(['https://github.com/o/r/pull/9']);
    expect(evidence.branches).toEqual(['main', 'feature/AU-4']);
    expect(evidence.primaryBranch).toBe('feature/AU-4');
  });
});
