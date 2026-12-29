import { isAbsolute, normalize } from 'node:path'

const additiveFields = [
  'durationMs', 'turns', 'fileOps', 'linesAdded', 'linesRemoved', 'linesModified', 'netLines',
  'toolCallsTotal', 'toolCallsSuccess', 'toolCallsFailure'
]
const optionalTotals = ['rootOwnCostUSD', 'unlinkedCostUSD', 'classifierCostUSD', 'premiumRequests']
const tokenKeys = ['input', 'output', 'cacheRead', 'cacheCreation', 'cacheCreation1h', 'total']
const invocationFields = ['totalCalls', 'successCount', 'failureCount']
const sum = (rows, key) => rows.reduce((total, row) => total + (row?.[key] ?? 0), 0)

function combinedTokens(rows) {
  return Object.fromEntries(tokenKeys.map(key => [key, sum(rows, key)]))
}

function groupsBy(rows, keyOf) {
  const groups = new Map()
  for (const row of rows) {
    const key = keyOf(row)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return groups
}

function mergeCounts(records, property, key, fields) {
  const groups = groupsBy(records.flatMap(record => record[property] ?? []), row => row[key])
  return [...groups.entries()].map(([value, rows]) => ({
    [key]: value,
    ...Object.fromEntries(fields.map(field => [field, sum(rows, field)]))
  }))
}

function costSeries(records) {
  const priced = records.filter(record => record.costUSD > 0 || record.tokens?.total > 0)
  if (priced.length <= 1) return priced[0]?.costSeries
  const windows = priced.map(record => record.costSeries ?? [])
  if (windows.some(points => !points.length || points[0].t < 1e12)) return undefined
  windows.sort((a, b) => a[0].t - b[0].t)
  const result = []
  let cost = 0
  let tokens = 0
  for (const points of windows) {
    if (result.length && points[0].t <= result.at(-1).t) return undefined
    result.push(...points.map(point => ({ ...point, cost: point.cost + cost, tokens: point.tokens + tokens })))
    cost = result.at(-1).cost
    tokens = result.at(-1).tokens
  }
  return result
}

function pricedRecords(records) {
  // Gemini and Kimi use whole-file readers in CodeMie. Keep one priced capture
  // per reader; the response-deduped and windowed readers can be added directly.
  const rollups = new Map()
  const rows = []
  for (const row of records) {
    const agent = row.agentName?.toLowerCase()
    if (row.costSource !== 'native-estimate' || (agent !== 'gemini' && agent !== 'kimi')) {
      rows.push(row)
      continue
    }
    const previous = rollups.get(agent)
    if (!previous || (row.tokens?.total ?? 0) >= (previous.tokens?.total ?? 0)) rollups.set(agent, row)
  }
  return rows.concat([...rollups.values()])
}

function mergeRecords(records) {
  if (records.length === 1) return records[0]
  records.sort((a, b) => a.startTime - b.startTime)
  const first = records[0]
  const usage = pricedRecords(records)
  const priced = usage.find(row => row.costSource || row.costUSD > 0) ?? first
  const merged = { ...priced, sessionId: first.sessionId, startTime: first.startTime }
  merged.title = records.find(row => row.title?.trim())?.title ?? ''
  for (const [field, label] of [['project', 'Multiple workspaces'], ['branch', 'Multiple branches']]) {
    const values = new Set(records.map(row => row[field]).filter(value => value && value !== 'Unknown'))
    merged[field] = values.size > 1 ? label : [...values][0] ?? first[field]
  }

  // CodeMie assigns each API response to one record before pricing the shared transcript.
  for (const key of additiveFields) merged[key] = sum(records, key)
  for (const key of ['costUSD', 'cacheReadCostUSD']) merged[key] = sum(usage, key)
  for (const key of optionalTotals) {
    if (usage.some(row => row[key] !== undefined)) merged[key] = sum(usage, key)
  }
  // The export only has counts of distinct files, so the exact union cannot be computed.
  for (const key of ['filesChanged', 'filesWritten', 'filesEdited']) {
    merged[key] = records.reduce((max, row) => Math.max(max, row[key] ?? 0), 0)
  }
  for (const key of ['tokens', 'rootOwnTokens', 'unlinkedTokens']) {
    if (usage.some(row => row[key])) merged[key] = combinedTokens(usage.map(row => row[key]))
  }
  for (const key of ['models', 'languages', 'unlinkedAgentIds']) {
    merged[key] = [...new Set(records.flatMap(row => row[key] ?? []))]
  }

  const modelGroups = groupsBy(usage.flatMap(row => row.perModelCost ?? []), row => row.model)
  merged.perModelCost = [...modelGroups.values()].map(rows => ({
    ...rows[0],
    tokens: combinedTokens(rows.map(row => row.tokens)),
    costUSD: sum(rows, 'costUSD'),
    unpriced: rows.every(row => row.unpriced),
    partial: rows.some(row => row.partial || row.unpriced) && !rows.every(row => row.unpriced)
  }))
  merged.tools = mergeCounts(records, 'tools', 'toolName', invocationFields).map(row => ({
    ...row, successRate: row.totalCalls ? 100 * row.successCount / row.totalCalls : 0
  }))
  for (const key of ['skillInvocations', 'agentInvocations', 'commandInvocations']) {
    merged[key] = mergeCounts(records, key, 'name', invocationFields)
  }
  const dispatches = records.flatMap(row => row.dispatches ?? [])
  merged.dispatches = [...groupsBy(dispatches, item => item.id || item).values()]
    .map(items => items.at(-1)).sort((a, b) => a.start - b.start)
  merged.dispatchesComplete = records.every(row => row.dispatchesComplete)
  merged.modelTimeline = usage.flatMap(row => row.modelTimeline ?? []).sort((a, b) => a.t - b.t)
  merged.hadLog = records.some(row => row.hadLog)
  merged.usagePartial = records.some(row => row.usagePartial)
  if (records.some(row => row.routingCostKnown !== undefined)) {
    merged.routingCostKnown = records.every(row => row.routingCostKnown !== false)
  }
  // A single record's timing and routing percentage should not describe the merged conversation.
  delete merged.observedStart
  delete merged.observedEnd
  delete merged.routedTurnsPct
  merged.costSeries = costSeries(usage)
  return merged
}

export function groupSessionRecords(records, detailsFor, transcriptFor = row => row.agentSessionFile) {
  const seen = new Set()
  const unique = records.filter(row => {
    if (seen.has(row.sessionId)) return false
    seen.add(row.sessionId)
    return true
  })
  const groups = groupsBy(unique, row => {
    const path = transcriptFor(row)
    return typeof path === 'string' && isAbsolute(path) ? normalize(path) : row
  })
  return [...groups.values()].map(rows => ({ ...mergeRecords(rows), ...detailsFor?.(rows) }))
}
