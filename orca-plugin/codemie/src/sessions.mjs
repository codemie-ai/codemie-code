import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { pathToFileURL } from 'node:url'
import { isAbsolute, join, relative, resolve, sep } from 'node:path'

import { codeMieExecutable, findExecutable, sessionReductionDecision } from './cli.mjs'
import { groupSessionRecords } from './session-groups.mjs'
import { sessionHistoryLookup } from './session-titles.mjs'

const pageSize = 30

function run(program, args, cwd, timeout = 55_000, identities) {
  return new Promise((resolve, reject) => {
    const child = spawn(program, args, {
      cwd, timeout, killSignal: 'SIGKILL', windowsHide: true,
      stdio: identities ? ['ignore', 'ignore', 'ignore', 'ipc'] : 'ignore',
      env: identities ? { ...process.env, CODEMIE_ORCA_SESSION_IPC: '1' } : process.env
    })
    let received = false
    if (identities) child.on('message', message => {
      if (message?.type !== 'orca.sessionIdentity' || !Array.isArray(message.identities)) return
      received = true
      for (const identity of message.identities) identities.set(identity.id, identity)
    })
    child.once('error', reject)
    child.once('close', code => code === 0 ? resolve(received) : reject(new Error('Could not run ' + program)))
  })
}

async function analytics(args, cwd, identities) {
  // Electron's embedded V8 can run out of memory on large histories. Run
  // analytics under standalone Node and raise only the child process heap limit.
  const node = await findExecutable(process.platform === 'win32' ? 'node.exe' : 'node') ?? process.execPath
  return run(node, ['--max-old-space-size=12288', await codeMieExecutable(), 'analytics', ...args], cwd, undefined, identities)
}

// The CLI matches substrings, so keep the exact scope check after export.
function exportFolders(roots = []) {
  const unique = [...new Set(roots)].sort()
  const outer = unique.filter(path => !unique.some(root => root !== path && contains(root, path)))
  return outer.length <= 40 ? outer : []
}

async function exportSessions(includeNative, folders) {
  const directory = await mkdtemp(join(tmpdir(), 'orca-codemie-sessions-'))
  const output = join(directory, 'sessions.json')
  try {
    const identities = new Map()
    const received = await analytics([
      ...folders.flatMap(path => ['--project', path]),
      '--include-external', includeNative ? 'always' : 'never', '--export', 'json', '--output', output
    ], directory, identities)
    const json = await readFile(output, 'utf8').catch(error => {
      if (error.code === 'ENOENT') return null
      throw error
    })
    // CodeMie exits successfully without writing an export when no sessions match.
    if (json === null) return { meta: {}, rows: [] }
    const { meta, sessions } = JSON.parse(json)
    if (!Array.isArray(sessions) || !meta) throw new Error('Invalid CodeMie analytics export')
    if (sessions.length && !received) throw new Error('Update CodeMie CLI to load sessions with privacy metadata.')
    return { meta, identities, rows: sessions.map(session => projectSession(session, identities.get(session.sessionId))).sort((a, b) => b.start - a.start) }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

async function generateReport(meta, rows) {
  const work = await mkdtemp(join(tmpdir(), 'orca-codemie-report-'))
  // A report may include session titles and local paths, so keep its parent private.
  const root = join(homedir(), '.codemie', 'orca-reports')
  let destination
  try {
    await mkdir(root, { recursive: true, mode: 0o700 })
    destination = await mkdtemp(join(root, 'report-'))
    const input = join(work, 'sessions.json')
    const output = join(destination, 'codemie-analytics.html')
    const { periodStart, periodEnd, capturedAt, ...metadata } = meta
    const sessions = rows.map(row => row.record)
    await writeFile(input, JSON.stringify({ meta: metadata, sessions }), { mode: 0o600 })
    await analytics(['view', '--input', input, '--export', 'html', '--output', output], work)
    return output
  } catch (error) {
    if (destination) await rm(destination, { recursive: true, force: true })
    throw error
  } finally {
    await rm(work, { recursive: true, force: true })
  }
}

async function openReport(path) {
  if (process.platform === 'win32') {
    await run('rundll32.exe', ['url.dll,FileProtocolHandler', pathToFileURL(path).href], undefined, 5_000)
  } else {
    await run(process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open', [path], undefined, 5_000)
  }
}

function projectSession(session, identity) {
  const project = identity?.project ?? session.project
  const models = session.perModelCost ?? []
  const priced = session.costUSD > 0 || session.costSource === 'authoritative' ||
    models.some(model => model.unpriced === false) || (!models.length && session.costSource === 'native-estimate')
  const cost = priced && Number.isFinite(session.costUSD) && session.costUSD >= 0 ? session.costUSD : null
  return {
    id: session.sessionId,
    title: typeof session.title === 'string' ? session.title.replace(/\s+/g, ' ').trim().slice(0, 160) : '',
    agent: session.agentName || 'Agent',
    start: Number.isFinite(session.startTime) ? session.startTime : 0,
    path: typeof project === 'string' && isAbsolute(project) ? resolve(project) : null,
    cost,
    record: session
  }
}

function local(row) {
  return row.hostId === 'local' || row.hostId === null
}

function contains(root, path) {
  const suffix = relative(root, path)
  return suffix === '' || (suffix !== '..' && !suffix.startsWith('..' + sep) && !isAbsolute(suffix))
}

async function currentScope(orca, scope) {
  if (scope === 'all') return { available: true, matches: () => true }
  const context = await orca.host.call('workspace.readContext', {})
  if (!context?.workspaceId) return { available: false, matches: () => false }
  const [{ workspaces }, { projects }] = await Promise.all([
    orca.host.call('workspace.list', {}),
    scope === 'project' ? orca.host.call('project.list', {}) : { projects: [] }
  ])
  const workspace = workspaces.find(row => row.id === context.workspaceId && local(row))
  if (!workspace) {
    return { available: false, matches: () => false }
  }
  const project = projects.find(row => row.id === workspace.projectId && local(row))
  const roots = scope === 'worktree' ? [workspace.path] : [
    ...(project ? [project.path] : []),
    ...workspaces.filter(row => workspace.projectId && row.projectId === workspace.projectId && local(row)).map(row => row.path),
    workspace.path
  ]
  const owns = path => roots.some(root => contains(root, path))
  const foreignRoots = [...projects, ...workspaces]
    .filter(row => local(row) && !roots.includes(row.path) && owns(row.path))
    .map(row => row.path)
  return {
    available: true,
    roots, workspaceId: workspace.id,
    key: createHash('sha256').update(context.workspaceId).digest('hex'),
    matches: row => row.path && owns(row.path) && !foreignRoots.some(root => contains(root, row.path))
  }
}

async function sessionHistory(orca, workspaceId) {
  const params = workspaceId ? { workspaceId, limit: 200 } : { limit: 200 }
  try {
    return (await orca.host.call('agent.listSessions', params, { signal: AbortSignal.timeout(8000) })).sessions ?? []
  } catch {
    return []
  }
}

async function hasTranscript({ record, cost }, identities) {
  const path = identities.get(record.sessionId)?.transcript ?? record.agentSessionFile
  if (cost === null || typeof path !== 'string' || !isAbsolute(path)) return false
  const info = await stat(path).catch(() => null)
  return Boolean(info?.isFile() && info.size > 0)
}

// Setup and committed project configs can change without an Orca event.
// Check each distinct original directory, including the CLI's missing-directory
// fallback for sessions with no project.
async function privacyMatches(rows, identities) {
  if (!rows.length) return true
  const reduced = await sessionReductionDecision()
  const decisions = new Map()
  for (const { record } of rows) {
    const identity = identities.get(record.sessionId)
    const project = (identity ? identity.project : record.project) || ''
    if (!decisions.has(project)) decisions.set(project, await reduced(project))
    if (decisions.get(project) !== Boolean(identity)) return false
  }
  return true
}

export function registerSessions(orca, cache = new Map()) {
  let workspaceId

  async function getView(input, retried = false) {
    const scope = ['project', 'worktree'].includes(input?.scope) ? input.scope : 'all'
    const terms = typeof input?.query === 'string'
      ? input.query.slice(0, 200).trim().toLowerCase().split(/\s+/).filter(Boolean)
      : []
    const includeNative = input?.includeNative === true
    const context = await currentScope(orca, scope)
    if (!context.available) return { context, filtered: [] }
    const folders = exportFolders(context.roots)
    const key = JSON.stringify([includeNative, ...folders])
    // Clearing the map also detaches in-flight exports.
    let snapshot = cache.get(key)
    if (!snapshot || input?.refresh) {
      snapshot = exportSessions(includeNative, folders)
      cache.set(key, snapshot)
      snapshot.catch(() => {
        if (cache.get(key) === snapshot) cache.delete(key)
      })
    }
    const [{ meta, rows, identities = new Map() }, ...historyRows] = await Promise.all([
      snapshot, sessionHistory(orca), context.workspaceId ? sessionHistory(orca, context.workspaceId) : []
    ])
    if (cache.get(key) !== snapshot) return getView({ ...input, refresh: false }, retried)
    if (!await privacyMatches(rows, identities)) {
      if (cache.get(key) === snapshot) cache.delete(key)
      if (retried) throw new Error('Session privacy changed during export. Refresh and try again.')
      return getView({ ...input, refresh: false }, true)
    }
    const selected = rows.filter(context.matches).map(row => row.record)
    const lookup = sessionHistoryLookup(historyRows.flat())
    // Keep activity for reduced sessions, but never restore a full history title.
    // Orca rejects the entire panel response if any field is undefined.
    const grouped = groupSessionRecords(
      selected,
      records => {
        const details = lookup(records)
        return records.some(record => identities.has(record.sessionId)) ? { active: details.active } : details
      },
      record => identities.get(record.sessionId)?.transcript ?? record.agentSessionFile
    )
      .map(({ active, ...record }) => ({ ...projectSession(record), active }))
    const matching = terms.length ? grouped.filter(({ title, agent, id }) => {
      const text = `${title} ${agent} ${id}`.toLowerCase()
      return terms.every(term => text.includes(term))
    }) : grouped
    const hasFile = await Promise.all(matching.map(row => hasTranscript(row, identities)))
    const filtered = matching.filter((_, index) => hasFile[index]).sort((a, b) => b.start - a.start)
    if (cache.get(key) !== snapshot) return getView({ ...input, refresh: false }, retried)
    return { meta, context, filtered }
  }

  return [
    orca.panels.handle('sessions.list', async input => {
      const { context, filtered } = await getView(input)
      filtered.sort((a, b) => Number(b.active) - Number(a.active) || b.start - a.start)
      const pages = Math.max(1, Math.ceil(filtered.length / pageSize))
      const page = Math.min(pages - 1, Number.isSafeInteger(input?.page) && input.page > 0 ? input.page : 0)
      return {
        available: context.available, key: context.key ?? null, page, pages, count: filtered.length,
        sessions: filtered.slice(page * pageSize, (page + 1) * pageSize).map(({ id, title, agent, start, cost, active }) => ({
          id, title, agent, start, cost, active
        }))
      }
    }),
    orca.panels.handle('sessions.report', async input => {
      const { meta, context, filtered } = await getView(input)
      if (!context.available || (context.key ?? null) !== input?.key) return { scopeChanged: true }
      const rows = typeof input.sessionId === 'string'
        ? filtered.filter(row => row.id === input.sessionId) : filtered
      if (rows.length === 0) return { scopeChanged: true }
      const path = await generateReport(meta, rows)
      const opened = await openReport(path).then(() => true, () => false)
      return { path, opened }
    }),
    orca.events.on('workspace.changed', ({ context }) => {
      const next = context?.workspaceId ?? null
      if (workspaceId === next) return
      workspaceId = next
      orca.panels.post('sessions.workspaceChanged')
    })
  ]
}
