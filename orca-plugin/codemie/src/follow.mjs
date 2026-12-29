import { mkdir, rmdir, stat } from 'node:fs/promises'
import { dirname } from 'node:path'

import { connectorFlag, connectorFlags, copilotConnectorIds, projectRule, readConnectors } from './connectors.mjs'

// Collection in CodeMie is path based: a worktree Orca creates later is a new path that nothing tracks. A
// project that is switched on here is "followed": its workspaces are kept on CodeMie's list as the project
// grows and shrinks.
//
// Orca's events are hints. The state is brought in line by `reconcile`, which is idempotent and runs on every
// event and now and then, so an event that was missed (the worker was down, a workspace was made outside Orca)
// is repaired the next time, and one that arrives twice does nothing.
//
// Kept in the plugin's own storage:
//   follow   { <projectId>: { claude?: true, copilot?: true } }  which projects to follow, per connector
//   registry { <workspaceId>: { path, projectId, owned } }  the workspaces of followed projects, with their real path,
//            because a removal event names a pseudo path for a project workspace and the folder is gone by then
//   journal  [{ at, kind, connector, label, detail? }]  the last automatic changes, newest last

const journalLimit = 20
const lookups = 4

const plain = value => value && typeof value === 'object' && !Array.isArray(value) ? value : {}

export async function readFollow(storage) {
  const stored = plain(await storage.get('follow'))
  const follow = {}
  for (const [projectId, flags] of Object.entries(stored)) {
    const names = Object.keys(connectorFlags).filter(name => plain(flags)[name] === true)
    if (names.length) follow[projectId] = Object.fromEntries(names.map(name => [name, true]))
  }
  return follow
}

export async function followedBy(storage, projectId) {
  const flags = (await readFollow(storage))[projectId] ?? {}
  return Object.fromEntries(Object.keys(connectorFlags).map(name => [name, flags[name] === true]))
}

export async function setFollow(storage, projectId, name, on) {
  connectorFlag(name)
  const follow = await readFollow(storage)
  const flags = { ...(follow[projectId] ?? {}) }
  if (on) flags[name] = true
  else delete flags[name]
  if (Object.keys(flags).length) follow[projectId] = flags
  else delete follow[projectId]
  await storage.set('follow', follow)
}

export async function readJournal(storage) {
  const stored = await storage.get('journal')
  return (Array.isArray(stored) ? stored : []).filter(entry => entry && typeof entry.kind === 'string').slice(-journalLimit)
}

async function record(ctx, entry) {
  const journal = await readJournal(ctx.storage)
  const last = journal.at(-1)
  // The same thing twice in a row is one entry: a repeated pass must not fill the journal.
  if (last && ['kind', 'connector', 'label', 'detail'].every(key => last[key] === entry[key])) return
  journal.push({ at: new Date(ctx.now()).toISOString(), ...entry })
  await ctx.storage.set('journal', journal.slice(-journalLimit))
}

// Old registry rows prove presence only. Only a successful automatic include grants removal rights.
function workspace(previous, path, projectId) {
  const owned = previous?.path === path && previous.projectId === projectId && Array.isArray(previous.owned)
    ? previous.owned.filter(id => id === 'claude' || copilotConnectorIds.includes(id)) : []
  return { path, projectId, owned, revisions: { ...plain(previous?.revisions) } }
}

async function readRegistry(storage) {
  const stored = plain(await storage.get('registry'))
  return Object.fromEntries(Object.entries(stored)
    .filter(([, entry]) => entry && typeof entry.path === 'string' && typeof entry.projectId === 'string'))
}

const canonical = (ctx, path) => Promise.resolve(ctx.api.canonicalizePath(path)).catch(() => path)

// Remembers the workspaces of followed projects. It only adds: an entry leaves the registry when its removal
// has been dealt with, or when its project is no longer followed.
export async function rememberWorkspaces(storage, rows, canonicalize) {
  const follow = await readFollow(storage)
  const registry = Object.fromEntries(Object.entries(await readRegistry(storage)).filter(([, entry]) => follow[entry.projectId]))
  for (const row of rows) {
    if (!row.projectId || !follow[row.projectId]) continue
    registry[row.id] = workspace(registry[row.id], await Promise.resolve(canonicalize(row.path)).catch(() => row.path), row.projectId)
  }
  await storage.set('registry', registry)
}

const covers = async (ctx, connector, path) =>
  (await projectRule(ctx.api, { paths: [path] }, connector, ctx.label))?.mode === 'included'

const flagFor = id => copilotConnectorIds.includes(id) ? '--' + id : connectorFlag(id)

// The CLI stores paths without entry IDs. A settings rewrite outside follow may
// have replaced any of them, including a remove/re-add between two events.
// Advance matching revisions together for our own writes to the shared file.
async function trackingChange(ctx, registry, name, before, run) {
  await run()
  const after = await ctx.api.trackingRevision(name)
  for (const row of Object.values(registry)) {
    if (before && row.revisions?.[name] === before) row.revisions[name] = after
  }
  return after
}

async function addPath(ctx, registry, name, connector, path, report) {
  const entry = { connector: name, label: ctx.label(path) }
  if (!connector?.connected) {
    if (report) await record(ctx, { ...entry, kind: 'skipped', detail: 'not connected' })
    return
  }
  // A connection for all projects already covers it.
  if (connector.scope === 'user' || connector.scope === 'global') return
  if (connector.scope !== 'project' || connector.corrupt) {
    if (report) await record(ctx, { ...entry, kind: 'skipped', detail: 'settings unavailable' })
    return
  }
  for (const root of connector.excludedProjects) {
    if (ctx.api.isPathInside(path, await ctx.api.canonicalizePath(root))) return
  }
  if (await covers(ctx, connector, path)) return
  try {
    const before = await ctx.api.trackingRevision(name)
    const revision = await trackingChange(ctx, registry, name, before, () =>
      ctx.api.run(['analytics', 'include', flagFor(connector.id ?? name), path], path))
    await record(ctx, { ...entry, kind: 'added' })
    return revision
  } catch {
    await record(ctx, { ...entry, kind: 'failed', detail: 'could not add' })
  }
}

// CodeMie takes a project off its list only for the folder the command runs in, and it removes the nearest
// folder with a `.git`. A removed workspace has no folder any more, so the folder is made again for the length
// of the command. That is only safe when nothing above the path is a repository (the command would drop that
// one instead), when the list does not become empty (CodeMie then removes every setting), and when the list
// is read again straight before and after, because the command's own result does not say what it removed.
// Returns false when the removal failed and should be tried again, true when it is settled (removed, not
// tracked, or deliberately kept).
async function dropPath(ctx, registry, name, path, revision) {
  const entry = { connector: name === 'claude' ? name : 'copilot', label: ctx.label(path) }
  const tracked = async () => {
    const all = await readConnectors(ctx.api)
    const connector = name === 'claude' ? all.claude : all.copilot?.clients?.find(client => client.id === name)
    if (!connector?.connected || connector.scope !== 'project' || connector.corrupt) return null
    return Promise.all(connector.trackedProjects.map(item => canonical(ctx, item)))
  }
  const before = await tracked()
  if (!before?.includes(path)) return true
  if (before.length < 2) return record(ctx, { ...entry, kind: 'kept', detail: 'last tracked path' }).then(() => true)
  if (await canonical(ctx, ctx.api.resolveProjectRoot(path)) !== path) {
    return record(ctx, { ...entry, kind: 'kept', detail: 'inside another repository' }).then(() => true)
  }
  if (!await stat(dirname(path)).then(() => true, () => false)) {
    return record(ctx, { ...entry, kind: 'kept', detail: 'parent folder is gone' }).then(() => true)
  }
  const exists = await stat(path).then(() => true, () => false)
  try {
    if (!exists) await mkdir(path)
    if (!revision || revision !== await ctx.api.trackingRevision(entry.connector)) {
      await record(ctx, { ...entry, kind: 'kept', detail: 'tracking settings changed' })
      return true
    }
    await trackingChange(ctx, registry, entry.connector, revision, () =>
      ctx.api.run(['disconnect', flagFor(name), '--scope', 'project', '--yes'], path))
  } catch {
    await record(ctx, { ...entry, kind: 'failed', detail: 'could not remove' })
    return false
  } finally {
    if (!exists) await rmdir(path).catch(() => {})
  }
  const after = await tracked()
  const stillTracked = Boolean(after?.includes(path))
  await record(ctx, stillTracked ? { ...entry, kind: 'failed', detail: 'still tracked' } : { ...entry, kind: 'removed' })
  return !stillTracked
}

// Drops the path for every followed connector; true only when none of them needs another attempt.
async function dropEverywhere(ctx, registry, names, entry) {
  const retry = []
  for (const id of workspace(entry, entry.path, entry.projectId).owned) {
    if (!names.includes(id === 'claude' ? 'claude' : 'copilot')) continue
    const name = id === 'claude' ? 'claude' : 'copilot'
    const revision = entry.revisions?.[name]
    if (!await dropPath(ctx, registry, id, entry.path, revision)) retry.push(id)
  }
  entry.owned = retry
  return retry.length === 0
}

async function findRow(ctx, event) {
  const ids = [event.workspaceListId, event.workspaceId].filter(Boolean)
  for (let attempt = 0; attempt < lookups; attempt += 1) {
    const { rows } = await ctx.listWorkspaces()
    const row = rows.find(item => ids.includes(item.id)) ?? rows.find(item => item.path === event.path)
    if (row) return row
    await ctx.sleep(400)
  }
  return null
}

// Brings CodeMie's list in line with the workspaces Orca has, for the followed projects (or one of them):
// a workspace that is not tracked is added, and a remembered one that Orca no longer lists is taken off.
// The connections it had to skip are journalled only for the workspace `reportId`: that is the one that
// just appeared, and the others were skipped before.
export async function reconcile(ctx, { projectId, reportId = null } = {}) {
  const follow = await readFollow(ctx.storage)
  const projectIds = Object.keys(follow).filter(id => !projectId || id === projectId)
  if (!projectIds.length) return
  const { rows, truncated } = await ctx.listWorkspaces()
  const registry = await readRegistry(ctx.storage)
  for (const id of projectIds) {
    const current = rows.filter(row => row.projectId === id)
    for (const row of current) {
      const path = await canonical(ctx, row.path)
      const entry = workspace(registry[row.id], path, id)
      registry[row.id] = entry
      for (const name of Object.keys(follow[id])) {
        const connector = (await readConnectors(ctx.api))[name]
        if (connector?.corrupt) continue
        for (const client of connector?.clients ?? [connector]) {
          const key = client?.id ?? name
          const revision = await addPath(ctx, registry, name, client, path, row.id === reportId)
          if (revision) {
            if (entry.revisions[name] !== revision) {
              entry.owned = entry.owned.filter(id => name === 'claude' ? id !== 'claude' : !copilotConnectorIds.includes(id))
            }
            entry.revisions[name] = revision
            if (!entry.owned.includes(key)) entry.owned.push(key)
          }
        }
      }
    }
    // Only a complete list can say that a workspace is gone, and an empty one (Orca still starting) says nothing.
    if (truncated || !rows.length) continue
    const listed = new Set(rows.map(row => row.id))
    for (const [workspaceId, entry] of Object.entries(registry)) {
      if (entry.projectId !== id) continue
      // Still listed, perhaps under another project: not removed.
      if (listed.has(workspaceId)) continue
      // A failed removal stays remembered, so a later pass tries again.
      if (await dropEverywhere(ctx, registry, Object.keys(follow[id]), entry)) delete registry[workspaceId]
    }
  }
  await ctx.storage.set('registry', registry)
}

export async function onCreated(ctx, event) {
  const row = await findRow(ctx, event)
  if (!row?.projectId) {
    ctx.log?.(row ? 'workspace.created: the new workspace is not part of an Orca project.'
      : 'workspace.created: the new workspace is not in the list Orca returned.')
    return
  }
  await reconcile(ctx, { projectId: row.projectId, reportId: row.id })
}

// The removed workspace's own entry is handled at once. Anything else that went missing is found by `reconcile`.
export async function onRemoved(ctx, event) {
  const registry = await readRegistry(ctx.storage)
  const ids = [event.workspaceId, event.workspaceListId].filter(Boolean)
  const id = ids.find(item => registry[item])
  if (!id) {
    ctx.log?.('workspace.removed: the removed workspace was not remembered.')
    return
  }
  const entry = registry[id]
  const followed = (await readFollow(ctx.storage))[entry.projectId]
  if (await dropEverywhere(ctx, registry, Object.keys(followed ?? {}), entry)) delete registry[id]
  await ctx.storage.set('registry', registry)
}
