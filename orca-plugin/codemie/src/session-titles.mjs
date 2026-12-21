import { basename } from 'node:path'

const uuid = '[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'
const uuidId = new RegExp(`^${uuid}$`, 'i')
const claudeFile = new RegExp(`^(${uuid})\\.jsonl$`, 'i')
const codexFile = new RegExp(`^rollout-.+-(${uuid})\\.jsonl$`, 'i')
const openCodeFile = /^(ses_[a-z\d]+)\.(?:json|jsonl)$/i

function agentId(value) {
  const agent = value?.toLowerCase().replace(/^codemie-(?=claude$|codex$|opencode$)/, '')
  if (agent === 'claude-acp') return 'claude'
  if (agent === 'opencode2' || agent === 'opencode-v2') return 'opencode'
  return agent
}

function key(agent, id) {
  return `${agent}\0${uuidId.test(id) ? id.toLowerCase() : id}`
}

function transcriptId(agent, path) {
  if (typeof path !== 'string') return undefined
  const filename = basename(path)
  if (agent === 'claude') return claudeFile.exec(filename)?.[1]
  if (agent === 'codex') return codexFile.exec(filename)?.[1]
  if (agent === 'opencode') return openCodeFile.exec(filename)?.[1]
}

export function sessionHistoryLookup(history, transcriptFor = row => row.agentSessionFile) {
  const sessions = new Map()
  for (const row of history) {
    const title = row.title?.trim()
    if (row.hostId !== 'local' || !row.sessionId) continue
    const identity = key(agentId(row.agent), row.sessionId)
    const previous = sessions.get(identity)
    const latest = title && (!previous?.title || row.updatedAt > previous.updatedAt)
      ? { title, updatedAt: row.updatedAt } : previous
    sessions.set(identity, { ...latest, active: row.running === true || previous?.active === true })
  }

  return records => {
    let nativeTitle
    let fallbackTitle
    let active = false
    // A native transcript ID ties all its CodeMie launch records to the same Orca chat.
    for (const record of records) {
      const { agentName, sessionId } = record
      const agent = agentId(agentName)
      const id = transcriptId(agent, transcriptFor(record))
      const byTranscript = id ? sessions.get(key(agent, id)) : undefined
      const byRecord = sessionId ? sessions.get(key(agent, sessionId)) : undefined
      if (byTranscript?.title && (!nativeTitle || byTranscript.updatedAt > nativeTitle.updatedAt)) nativeTitle = byTranscript
      if (byRecord?.title && (!fallbackTitle || byRecord.updatedAt > fallbackTitle.updatedAt)) fallbackTitle = byRecord
      active ||= byTranscript?.active === true || byRecord?.active === true
    }
    const title = nativeTitle?.title ?? fallbackTitle?.title
    return { ...(title ? { title } : {}), active }
  }
}
