import assert from 'node:assert/strict'
import { test } from 'node:test'

import { organizeBudgets } from '../src/budgets.mjs'
import { groupSessionRecords } from '../src/session-groups.mjs'
import { sessionHistoryLookup } from '../src/session-titles.mjs'

const transcript = process.platform === 'win32' ? 'C:\\t\\a.jsonl' : '/t/a.jsonl'
const tokens = (total) => ({ input: total, output: 0, cacheRead: 0, cacheCreation: 0, cacheCreation1h: 0, total })
const record = (sessionId, extra = {}) => ({
  sessionId, startTime: 1, agentName: 'claude', costUSD: 0, tokens: tokens(0), ...extra
})

test('records sharing a transcript merge into one session with summed cost and tokens', () => {
  const rows = groupSessionRecords([
    record('s2', { startTime: 20, agentSessionFile: transcript, costUSD: 2, tokens: tokens(200), turns: 3, title: 'second' }),
    record('s1', { startTime: 10, agentSessionFile: transcript, costUSD: 1, tokens: tokens(100), turns: 2 }),
    record('s3', { startTime: 5, costUSD: 7 })
  ])
  assert.equal(rows.length, 2)
  const merged = rows.find(row => row.sessionId === 's1')
  assert.equal(merged.costUSD, 3)
  assert.equal(merged.tokens.total, 300)
  assert.equal(merged.turns, 5)
  assert.equal(merged.startTime, 10)
  assert.equal(merged.title, 'second')
  assert.equal(rows.find(row => row.sessionId === 's3').costUSD, 7)
})

test('a repeated session id is counted once', () => {
  const rows = groupSessionRecords([
    record('s1', { agentSessionFile: transcript, costUSD: 1 }),
    record('s1', { agentSessionFile: transcript, costUSD: 1 })
  ])
  assert.equal(rows.length, 1)
  assert.equal(rows[0].costUSD, 1)
})

test('records without an absolute transcript path are never merged', () => {
  const rows = groupSessionRecords([
    record('a', { agentSessionFile: 'relative.jsonl', costUSD: 1 }),
    record('b', { agentSessionFile: 'relative.jsonl', costUSD: 1 })
  ])
  assert.equal(rows.length, 2)
})

test('detailsFor is merged into each group', () => {
  const rows = groupSessionRecords([record('a')], list => ({ active: list.length === 1 }))
  assert.equal(rows[0].active, true)
})

const claudeId = '11111111-2222-3333-4444-555555555555'

test('session titles match by record id and by transcript id, newest title wins', () => {
  const lookup = sessionHistoryLookup([
    { hostId: 'local', agent: 'claude', sessionId: claudeId, title: 'old', updatedAt: 1 },
    { hostId: 'local', agent: 'claude', sessionId: claudeId.toUpperCase(), title: 'new', updatedAt: 2, running: true },
    { hostId: 'remote', agent: 'claude', sessionId: 'zzz', title: 'remote', updatedAt: 9 }
  ])
  const byTranscript = lookup([{ agentName: 'claude', agentSessionFile: `/x/${claudeId}.jsonl`, sessionId: 'other' }])
  assert.deepEqual(byTranscript, { title: 'new', active: true })
  const byRecord = lookup([{ agentName: 'codemie-claude', sessionId: claudeId }])
  assert.deepEqual(byRecord, { title: 'new', active: true })
})

test('session titles: no match gives no title and not active; remote hosts are ignored', () => {
  const lookup = sessionHistoryLookup([{ hostId: 'remote', agent: 'claude', sessionId: 'zzz', title: 'remote', updatedAt: 9 }])
  assert.deepEqual(lookup([{ agentName: 'claude', sessionId: 'zzz' }]), { active: false })
  assert.deepEqual(lookup([{ agentName: 'claude', sessionId: 'nope' }]), { active: false })
})

test('budgets group by project, mark personal, and drop projects whose limits are all null', () => {
  const budgets = organizeBudgets([
    { project_name: 'Acme', budget_limit: 100, current_spending: 10, total: 10, is_default: true },
    { project_name: 'Acme (CLI)', budget_limit: 50, current_spending: 5, total: 10 },
    { project_name: 'me@example.com', budget_limit: 20, current_spending: 1, total: 5 },
    { project_name: 'NoLimit', budget_limit: null },
    { project_name: '  ' }
  ], 'ME@example.com', [{ name: 'prof', project: 'Acme' }])
  assert.deepEqual(budgets.map(project => project.label), ['Acme', 'Personal'])
  const acme = budgets[0]
  assert.equal(acme.isDefault, true)
  assert.deepEqual(acme.profiles, ['prof'])
  assert.deepEqual(acme.limits.map(limit => [limit.category, limit.label, limit.limit]), [['platform', 'Platform', 100], ['cli', 'CLI', 50]])
})
