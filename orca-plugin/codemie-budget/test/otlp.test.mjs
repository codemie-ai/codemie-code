import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, sep } from 'node:path'
import { after, test } from 'node:test'

import { registerOtlp } from '../src/otlp.mjs'

const base = mkdtempSync(join(tmpdir(), 'orca-otlp-'))
after(() => rmSync(base, { recursive: true, force: true }))

const repo = name => {
  const root = join(base, name)
  mkdirSync(join(root, '.git'), { recursive: true })
  return root
}
const a = repo('a')
const b = repo('b')
const c = repo('c')
const lone = join(base, 'lone')
mkdirSync(lone)
const home = join(base, 'home')

const worktree = (id, path, projectId, project) => ({ id, path, projectId, project, kind: 'worktree', hostId: 'local', name: id })
const defaultRows = () => [
  worktree('w1', a, 'p1', 'demo'),
  worktree('w2', b, 'p1', 'demo'),
  worktree('x1', c, 'p2', 'other'),
  { id: 'n1', path: lone, kind: 'folder', hostId: 'local', name: 'lone' }
]

const idle = connector => ({
  connector, connected: false, scope: 'not-connected', trackedProjects: [], enabled: true, excludedProjects: [], preferencesCorrupt: false
})

// A minimal stand-in for the CodeMie SDK the worker loads: only what the Analytics view reads and calls.
function fakeSdk({
  connected = true, enabled = true, scope = 'project', tracked = [a, b], excluded = [], global = 'off', projects = {},
  copilot = {}, profile = null, globalProfiles = {}, failing = []
} = {}) {
  const flags = new Map([[join(home, 'codemie-cli.config.json'), global]])
  for (const [root, state] of Object.entries(projects)) flags.set(join(root, '.codemie', 'codemie-cli.config.json'), state)
  const calls = []
  return {
    calls,
    collectClaudeAnalyticsStatus: async () => ({
      hooksInstalled: connected, enabled, scope, trackedProjects: tracked, excludedProjects: excluded, preferencesCorrupt: false
    }),
    collectCopilotAnalyticsStatus: async id => ({ ...idle(id), ...(copilot[id] ?? {}) }),
    trackingRevision: async () => 'initial',
    canonicalizePath: async path => path,
    isPathInside: (path, root) => path === root || path.startsWith(root + sep),
    resolveProjectRoot: start => {
      let current = start
      while (true) {
        if ([a, b, c].includes(current)) return current
        const parent = dirname(current)
        if (parent === current) return start
        current = parent
      }
    },
    ConfigLoader: {
      load: async () => profile ?? {},
      resolveProfileIdentity: async () => ({ isLocalProfile: false }),
      loadMultiProviderConfig: async () => ({ profiles: globalProfiles })
    },
    readBackgroundChoice: async () => ({ kind: 'none' }),
    backgroundDestination: async () => null,
    readConnectionRecord: async () => null,
    run: async (args, cwd) => {
      calls.push(['run', args, cwd])
      if (failing.includes(args[1])) throw Object.assign(new Error('failed'), { stderr: 'x' })
      // `disconnect --scope project` takes the folder it runs in off the list, like the real command.
      if (args[0] === 'disconnect' && tracked.includes(cwd)) tracked.splice(tracked.indexOf(cwd), 1)
      if (args[0] === 'analytics' && args[1] === 'include' && !tracked.includes(args[3])) tracked.push(args[3])
      return { stdout: JSON.stringify({ status: 'running' }) }
    },
    getCodemiePath: name => join(home, name),
    readReductionFlag: async file => flags.get(file) ?? 'off',
    writeGlobalReductionFlag: async on => {
      calls.push(['global', on])
      flags.set(join(home, 'codemie-cli.config.json'), on ? 'on' : 'off')
    },
    writeProjectReductionFlag: async root => { calls.push(['write', root]) },
    removeProjectReductionFlag: async root => { calls.push(['remove', root]); return false },
    addOptedInProject: async root => { calls.push(['list+', root]) },
    removeOptedInProject: async root => { calls.push(['list-', root]) },
    addProjectConfigVersion: async () => true,
    readOptedInProjects: async () => [],
    isClaudeCodeOtlpOnProtobuf: async () => false
  }
}

function memoryStorage(initial = {}) {
  const data = new Map(Object.entries(initial))
  return {
    get: async key => structuredClone(data.get(key) ?? null),
    set: async (key, value) => { data.set(key, structuredClone(value)) },
    delete: async key => { data.delete(key) },
    keys: async () => [...data.keys()],
    dump: () => Object.fromEntries(data)
  }
}

function setup({ open = 'w1', rows = defaultRows(), truncated = false, stored = {}, ...options } = {}) {
  const view = { open, rows, truncated }
  const host = {
    call: async name => ({
      'workspace.readContext': { workspaceId: view.open },
      'workspace.list': { workspaces: view.rows, truncated: view.truncated }
    }[name])
  }
  const handlers = {}
  const events = {}
  const storage = memoryStorage(stored)
  const logged = []
  const orca = {
    host, storage, log: message => logged.push(message),
    events: { on: (name, handler) => (events[name] = handler, { dispose() {} }) },
    panels: { handle: (name, handler) => (handlers[name] = handler, { dispose() {} }) }
  }
  const sdk = fakeSdk(options)
  registerOtlp(orca, async () => sdk, { invalidateSessions: options.invalidateSessions, sleep: async () => {} })
  return {
    sdk, storage, view, logged, read: () => handlers['otlp.read'](), change: input => handlers['otlp.change'](input),
    emit: (name, payload) => events[name](payload)
  }
}

const runs = (sdk, word) => sdk.calls.filter(call => call[0] === 'run' && call[1][0] === word).map(call => call[1])
const writes = sdk => sdk.calls.filter(call => call[0] !== 'run')

test('the view shows the project of the open workspace and every workspace it has', async () => {
  const { read } = setup()
  const { project, claude } = await read()
  assert.equal(project.name, 'demo')
  assert.equal(project.members, 2)
  assert.equal(project.linked, true)
  assert.deepEqual(project.follow, { claude: false, copilot: false })
  assert.deepEqual(claude.rule.paths.map(entry => entry.label), [a, b])
})

test('a workspace outside any Orca project is shown and cannot be switched as a project', async () => {
  const { read } = setup({ open: 'n1' })
  const { project } = await read()
  assert.equal(project.linked, false)
  assert.match(project.blocked, /not part of an Orca project/)
})

test('a list Orca did not finish is a reason not to change the project', async () => {
  const { read } = setup({ truncated: true })
  assert.match((await read()).project.blocked, /every workspace/)
})

test('a connection that tracks one workspace of the project shows the project as partly collected', async () => {
  const { read } = setup({ scope: 'project', tracked: [a] })
  const rule = (await read()).claude.rule
  assert.equal(rule.mode, 'mixed')
  assert.deepEqual(rule.paths, [{ label: a, included: true }, { label: b, included: false }])
})

test('the project is collected when the connection tracks all of it, and not when it tracks only another project', async () => {
  assert.equal((await setup({ tracked: [a, b] }).read()).claude.rule.mode, 'included')
  assert.equal((await setup({ tracked: [c] }).read()).claude.rule.mode, 'excluded')
})

test('excluding one workspace of a user-scope connection shows as partly collected', async () => {
  const rule = (await setup({ scope: 'user', tracked: [], excluded: [b] }).read()).claude.rule
  assert.equal(rule.mode, 'mixed')
  assert.deepEqual(rule.paths.map(entry => entry.included), [true, false])
})

test('a parent folder that excludes the project is reported as the reason', async () => {
  const rule = (await setup({ scope: 'user', tracked: [], excluded: [base] }).read()).claude.rule
  assert.deepEqual([rule.mode, rule.inherited], ['excluded', true])
})

test('the view shows machine collection, scope and prompt hiding together', async () => {
  const state = await setup({ scope: 'user', tracked: [], global: 'on' }).read()
  assert.equal(state.claude.connected, true)
  assert.equal(state.claude.scope, 'user')
  assert.equal(state.reduction.global, 'on')
})

test('the project part counts the repositories and their combined prompt setting', async () => {
  const { reduction } = await setup({ projects: { [a]: 'on', [b]: 'off' } }).read()
  assert.deepEqual(reduction.project, { mode: 'mixed', repositories: 2 })
})

test('hiding prompts for the project reaches every repository of it', async () => {
  const { sdk, read, change } = setup()
  const key = (await read()).project.key
  const result = await change({ action: 'reduction-project', on: true, projectKey: key })
  assert.equal(result.error, null)
  assert.deepEqual(writes(sdk), [['write', a], ['list+', a], ['write', b], ['list+', b]])
})

test('a change for another project is refused', async () => {
  const { sdk, change } = setup()
  const result = await change({ action: 'reduction-project', on: true, projectKey: 'other' })
  assert.match(result.error, /project changed/)
  assert.deepEqual(writes(sdk), [])
})

test('turning prompt hiding off for a project is refused while it is on for all', async () => {
  const { sdk, read, change } = setup({ global: 'on' })
  const key = (await read()).project.key
  assert.match((await change({ action: 'reduction-project', on: false, projectKey: key })).error, /all projects/)
  assert.deepEqual(writes(sdk), [])
})

test('the global switch writes the setting and the view returns the new state', async () => {
  const { sdk, change } = setup()
  const result = await change({ action: 'reduction-global', on: true })
  assert.equal(result.error, null)
  assert.ok(sdk.calls.some(call => call[0] === 'global' && call[1] === true))
  assert.equal(result.value.reduction.global, 'on')
  assert.match((await change({ action: 'reduction-global', on: 'yes' })).error, /Choose/)
})

test('switching to http/json reconnects with the same connect command setup runs', async () => {
  const { sdk, change } = setup()
  assert.equal((await change({ action: 'reconnect-json' })).error, null)
  assert.deepEqual(runs(sdk, 'connect')[0], ['connect', '--claude-otlp', '--yes'])
})

test('switching to http/json needs an existing connection', async () => {
  const { sdk, change } = setup({ connected: false, scope: 'not-configured', tracked: [] })
  assert.match((await change({ action: 'reconnect-json' })).error, /Connect CodeMie OTLP first/)
  assert.equal(runs(sdk, 'connect').length, 0)
})

function bareOrca(sdk) {
  const handlers = {}
  const orca = {
    host: { call: async name => ({ 'workspace.readContext': { workspaceId: 'w1' }, 'workspace.list': { workspaces: defaultRows() } }[name]) },
    storage: memoryStorage(), log() {}, events: { on: () => ({ dispose() {} }) },
    panels: { handle: (name, handler) => (handlers[name] = handler, { dispose() {} }) }
  }
  registerOtlp(orca, async () => sdk)
  return handlers
}

test('a CLI without prompt hiding still shows collection', async () => {
  const sdk = fakeSdk()
  delete sdk.readOptedInProjects
  const state = await bareOrca(sdk)['otlp.read']()
  assert.equal(state.reduction, null)
  assert.equal(state.claude.connected, true)
})

test('a CLI without Copilot support leaves that section unavailable', async () => {
  const sdk = fakeSdk()
  delete sdk.collectCopilotAnalyticsStatus
  const handlers = bareOrca(sdk)
  const state = await handlers['otlp.read']()
  assert.equal(state.copilot, null)
  assert.match((await handlers['otlp.change']({ action: 'global', connector: 'copilot', enabled: false })).error, /cannot manage/)
})

test('Copilot is not connected until one of its connectors is', async () => {
  const state = await setup().read()
  assert.equal(state.copilot.connected, false)
  assert.equal(state.copilot.rule, null)
})

test('Copilot shows Chat and CLI as one connection that is on only when both are', async () => {
  const copilot = (await setup({
    copilot: {
      'copilot-chat-otlp': { connected: true, scope: 'user' },
      'copilot-cli-otlp': { connected: true, scope: 'user', enabled: false }
    }
  }).read()).copilot
  assert.deepEqual([copilot.connected, copilot.scope, copilot.enabled], [true, 'user', false])
})

test('Copilot connectors with different scopes are shown separately', async () => {
  const copilot = (await setup({
    copilot: {
      'copilot-chat-otlp': { connected: true, scope: 'user' },
      'copilot-cli-otlp': { connected: true, scope: 'project', trackedProjects: [a] }
    }
  }).read()).copilot
  assert.equal(copilot.scope, 'mixed')
  assert.deepEqual(copilot.rule.clients.map(client => client.rule.mode), ['included', 'mixed'])
})

test('a project is tracked by Copilot only where both connectors track it', async () => {
  const rule = (await setup({
    copilot: {
      'copilot-chat-otlp': { connected: true, scope: 'project', trackedProjects: [a, b] },
      'copilot-cli-otlp': { connected: true, scope: 'project', trackedProjects: [a] }
    }
  }).read()).copilot.rule
  assert.deepEqual([rule.mode, rule.paths.map(entry => entry.included)], ['mixed', [true, false]])
})

test('Copilot and Claude are controlled separately', async () => {
  const { sdk, read, change } = setup({
    copilot: { 'copilot-chat-otlp': { connected: true, scope: 'user' }, 'copilot-cli-otlp': { connected: true, scope: 'user' } }
  })
  const key = (await read()).project.key
  assert.equal((await change({ action: 'global', connector: 'copilot', enabled: false })).error, null)
  assert.equal((await change({ action: 'project', connector: 'copilot', enabled: false, projectKey: key })).error, null)
  assert.equal((await change({ action: 'global', enabled: false })).error, null)
  assert.deepEqual(runs(sdk, 'analytics'), [
    ['analytics', 'disable', '--copilot-otlp'],
    ['analytics', 'exclude', '--copilot-otlp', a],
    ['analytics', 'exclude', '--copilot-otlp', b],
    ['analytics', 'disable', '--claude-otlp']
  ])
})

test('an unknown connector is refused before anything runs', async () => {
  const { sdk, change } = setup()
  assert.match((await change({ action: 'global', connector: 'gemini', enabled: false })).error, /Claude or Copilot/)
  assert.equal(runs(sdk, 'analytics').length, 0)
})

const ssoProfile = {
  name: 'work', provider: 'ai-run-sso', codeMieProject: 'team', baseUrl: 'https://codemie.example.com/code-assistant-api'
}
const globalSso = {
  work: { provider: 'ai-run-sso', codeMieProject: 'team', baseUrl: 'https://codemie.example.com/code-assistant-api' },
  other: { provider: 'ai-run-sso', codeMieProject: 'lab', codeMieUrl: 'https://other.example.com' },
  noProject: { provider: 'ai-run-sso', baseUrl: 'https://codemie.example.com/code-assistant-api' },
  personal: { provider: 'anthropic-subscription', codeMieProject: 'mine', baseUrl: 'https://api.anthropic.com' }
}
const subscriptionProfile = { name: 'personal', provider: 'anthropic-subscription', codeMieProject: 'mine', baseUrl: 'https://api.anthropic.com' }
const unconnected = { connected: false, scope: 'not-configured', tracked: [] }

test('connecting Copilot globally uses the Copilot flag and the chosen profile', async () => {
  const { sdk, read, change } = setup({ ...unconnected, profile: ssoProfile })
  const { project } = await read()
  const result = await change({
    action: 'connect', connector: 'copilot', scope: 'user', projectKey: project.key, profileRef: project.profile.ref
  })
  assert.equal(result.error, null)
  assert.deepEqual(runs(sdk, 'connect')[0], ['connect', '--copilot-otlp', '--scope', 'user', '--profile', 'work', '--yes'])
})

test('connecting a project includes every workspace of it and follows it', async () => {
  const { sdk, storage, read, change } = setup({ ...unconnected, profile: ssoProfile })
  const { project } = await read()
  await change({ action: 'connect', connector: 'copilot', scope: 'project', projectKey: project.key, profileRef: project.profile.ref })
  assert.deepEqual(sdk.calls.filter(call => call[1]?.[0] !== 'status').map(call => call[1]), [
    ['connect', '--copilot-otlp', '--scope', 'project', '--profile', 'work', '--yes'],
    ['analytics', 'include', '--copilot-otlp', a],
    ['analytics', 'include', '--copilot-otlp', b]
  ])
  assert.deepEqual(storage.dump().follow, { p1: { copilot: true } })
})

test('an already connected connector cannot be connected again', async () => {
  const { sdk, read, change } = setup({ profile: ssoProfile })
  const { project } = await read()
  const result = await change({ action: 'connect', connector: 'claude', scope: 'user', projectKey: project.key, profileRef: project.profile.ref })
  assert.match(result.error, /changed/)
  assert.equal(runs(sdk, 'connect').length, 0)
})

test('a connection can use any global SSO profile that has a project', async () => {
  const { read } = setup({ ...unconnected, globalProfiles: globalSso })
  assert.deepEqual((await read()).profiles.map(profile => profile.name).sort(), ['other', 'work'])
})

test('a project on a subscription profile can still connect through a global SSO profile', async () => {
  const { sdk, read, change } = setup({ ...unconnected, globalProfiles: globalSso, profile: subscriptionProfile })
  const state = await read()
  assert.equal(state.project.profile.name, 'personal')
  const other = state.profiles.find(profile => profile.name === 'other')
  const result = await change({ action: 'connect', connector: 'claude', scope: 'user', projectKey: state.project.key, profileRef: other.ref })
  assert.equal(result.error, null)
  assert.deepEqual(runs(sdk, 'connect')[0], ['connect', '--claude-otlp', '--scope', 'user', '--profile', 'other', '--yes'])
})

test('a profile that is not on the list cannot be used to connect', async () => {
  const { sdk, read, change } = setup({ ...unconnected, globalProfiles: globalSso })
  const { project, profiles } = await read()
  for (const profileRef of [profiles[0].ref + 'x', 'noProject', 'personal']) {
    const result = await change({ action: 'connect', connector: 'claude', scope: 'user', projectKey: project.key, profileRef })
    assert.match(result.error, /changed/)
  }
  assert.equal(runs(sdk, 'connect').length, 0)
})

test('a workspace profile with the name of a stored one is listed once, with the stored address', async () => {
  const { read } = setup({ ...unconnected, globalProfiles: globalSso, profile: { ...globalSso.work, name: 'work', baseUrl: 'http://localhost:50562' } })
  const work = (await read()).profiles.filter(profile => profile.name === 'work')
  assert.equal(work.length, 1)
  assert.deepEqual([work[0].environment, work[0].current], ['https://codemie.example.com', true])
})

test('switching a project on includes all its workspaces and follows it, and switching it off undoes both', async () => {
  const { sdk, storage, read, change } = setup({ scope: 'project', tracked: [a] })
  const key = (await read()).project.key
  assert.equal((await change({ action: 'project', enabled: true, projectKey: key })).error, null)
  assert.deepEqual(runs(sdk, 'analytics'), [['analytics', 'include', '--claude-otlp', a], ['analytics', 'include', '--claude-otlp', b]])
  assert.deepEqual(storage.dump().follow, { p1: { claude: true } })
  const off = await change({ action: 'project', enabled: false, projectKey: key })
  assert.equal(off.error, null)
  assert.deepEqual(storage.dump().follow, {})
  assert.equal(off.value.project.follow.claude, false)
})

test('a connection for all projects is switched without following, since new workspaces are collected anyway', async () => {
  const { storage, read, change } = setup({ scope: 'user', tracked: [], excluded: [b] })
  const key = (await read()).project.key
  assert.equal((await change({ action: 'project', enabled: true, projectKey: key })).error, null)
  assert.deepEqual(storage.dump().follow ?? {}, {})
})

test('following can be changed on its own, and not for a connection that already collects everything', async () => {
  const { storage, read, change } = setup({ scope: 'project' })
  const key = (await read()).project.key
  assert.equal((await change({ action: 'follow', enabled: true, projectKey: key })).error, null)
  assert.deepEqual(storage.dump().follow, { p1: { claude: true } })
  assert.equal((await change({ action: 'follow', enabled: false, projectKey: key })).error, null)
  assert.deepEqual(storage.dump().follow, {})
  const wide = setup({ scope: 'user', tracked: [] })
  const wideKey = (await wide.read()).project.key
  assert.match((await wide.change({ action: 'follow', enabled: true, projectKey: wideKey })).error, /every project/)
})

test('a workspace outside any project cannot be followed', async () => {
  const { read, change } = setup({ open: 'n1', scope: 'project' })
  const key = (await read()).project.key
  assert.ok((await change({ action: 'follow', enabled: true, projectKey: key })).error)
})

const followed = { follow: { p1: { claude: true } } }
const managed = (id, path) => ({
  ...followed, registry: { [id]: { projectId: 'p1', path, owned: ['claude'], revisions: { claude: 'initial' } } }
})
const created = id => ({ workspaceId: id, workspaceListId: id, kind: 'worktree', path: join(base, id), branch: id })
const addRow = (view, id, projectId = 'p1') => view.rows.push(worktree(id, join(base, id), projectId, projectId === 'p1' ? 'demo' : 'other'))

test('a new workspace of a followed project is added to the connection', async () => {
  const { sdk, view, read, emit } = setup({ stored: followed })
  await read()
  addRow(view, 'new-1')
  await emit('workspace.created', created('new-1'))
  assert.deepEqual(runs(sdk, 'analytics'), [['analytics', 'include', '--claude-otlp', join(base, 'new-1')]])
  assert.equal(sdk.calls.find(call => call[1]?.[1] === 'include')[2], join(base, 'new-1'))
  const { journal } = await read()
  assert.deepEqual(journal.map(entry => [entry.kind, entry.connector, entry.label]), [['added', 'claude', join(base, 'new-1')]])
})

test('a new workspace of a project that is not followed is left alone', async () => {
  const { sdk, view, emit } = setup()
  addRow(view, 'new-2')
  await emit('workspace.created', created('new-2'))
  assert.equal(runs(sdk, 'analytics').length, 0)
})

test('a new workspace of another project is left alone', async () => {
  const { sdk, view, emit } = setup({ stored: followed })
  addRow(view, 'new-3', 'p2')
  await emit('workspace.created', created('new-3'))
  assert.equal(runs(sdk, 'analytics').length, 0)
})

test('a connection for all projects needs nothing added', async () => {
  const { sdk, view, emit } = setup({ stored: followed, scope: 'user', tracked: [] })
  addRow(view, 'new-4')
  await emit('workspace.created', created('new-4'))
  assert.equal(runs(sdk, 'analytics').length, 0)
})

test('a connector that is not connected is skipped and said so', async () => {
  const { view, read, emit } = setup({ stored: followed, ...unconnected })
  addRow(view, 'new-5')
  await emit('workspace.created', created('new-5'))
  assert.deepEqual((await read()).journal.map(entry => [entry.kind, entry.detail]), [['skipped', 'not connected']])
})

test('a workspace the connection already tracks is not added twice', async () => {
  const { sdk, view, emit } = setup({ stored: followed, tracked: [a, b, join(base, 'new-6')] })
  addRow(view, 'new-6')
  await emit('workspace.created', created('new-6'))
  assert.equal(runs(sdk, 'analytics').length, 0)
})

test('a failing include is recorded and does not raise', async () => {
  const { view, read, emit } = setup({ stored: followed, failing: ['include'] })
  addRow(view, 'new-7')
  await emit('workspace.created', created('new-7'))
  assert.deepEqual((await read()).journal.map(entry => entry.kind), ['failed'])
})

test('an event for a workspace Orca does not list is ignored and logged', async () => {
  const { sdk, logged, emit } = setup({ stored: followed })
  await emit('workspace.created', created('ghost'))
  assert.equal(runs(sdk, 'analytics').length, 0)
  assert.deepEqual(logged, ['workspace.created: the new workspace is not in the list Orca returned.'])
})

test('a new workspace outside any project is logged and left alone', async () => {
  const { sdk, view, logged, emit } = setup({ stored: followed })
  view.rows.push({ id: 'loose', path: join(base, 'loose'), kind: 'folder', hostId: 'local', name: 'loose' })
  await emit('workspace.created', created('loose'))
  assert.equal(runs(sdk, 'analytics').length, 0)
  assert.deepEqual(logged, ['workspace.created: the new workspace is not part of an Orca project.'])
})

test('a removed workspace is taken off the list by its real path, not the one in the event', async () => {
  const gone = join(base, 'gone-ws')
  const { sdk, view, read, emit } = setup({ stored: managed('gone-1', gone), tracked: [a, b, gone] })
  view.rows.push(worktree('gone-1', gone, 'p1', 'demo'))
  await read()
  view.rows.splice(view.rows.findIndex(row => row.id === 'gone-1'), 1)
  await emit('workspace.removed', { workspaceId: 'gone-1', workspaceListId: 'identity:xyz', kind: 'worktree', path: gone + '::workspace:abc' })
  assert.deepEqual(runs(sdk, 'disconnect'), [['disconnect', '--claude-otlp', '--scope', 'project', '--yes']])
  assert.equal(sdk.calls.find(call => call[1]?.[0] === 'disconnect')[2], gone)
  assert.equal(existsSync(gone), false)
  assert.deepEqual((await read()).journal.map(entry => entry.kind), ['removed'])
})

test('the last tracked path is never taken off, because that would remove the whole connection', async () => {
  const gone = join(base, 'gone-last')
  const { sdk, view, read, emit } = setup({ stored: managed('gone-2', gone), tracked: [gone] })
  view.rows.push(worktree('gone-2', gone, 'p1', 'demo'))
  await read()
  await emit('workspace.removed', { workspaceId: 'gone-2', kind: 'worktree', path: gone })
  assert.equal(runs(sdk, 'disconnect').length, 0)
  assert.deepEqual((await read()).journal.map(entry => [entry.kind, entry.detail]), [['kept', 'last tracked path']])
})

test('a removed workspace of a project that is not followed is left alone', async () => {
  const gone = join(base, 'gone-3')
  const { sdk, view, read, emit } = setup({ tracked: [a, b, gone] })
  view.rows.push(worktree('gone-3', gone, 'p1', 'demo'))
  await read()
  await emit('workspace.removed', { workspaceId: 'gone-3', kind: 'worktree', path: gone })
  assert.equal(runs(sdk, 'disconnect').length, 0)
})

test('a removed workspace nobody remembers is ignored and logged', async () => {
  const { sdk, logged, emit } = setup({ stored: followed })
  await emit('workspace.removed', { workspaceId: 'never-seen', kind: 'worktree', path: join(base, 'never-seen') })
  assert.equal(runs(sdk, 'disconnect').length, 0)
  assert.deepEqual(logged, ['workspace.removed: the removed workspace was not remembered.'])
})

test('a removed workspace that was never tracked leaves the list alone', async () => {
  const gone = join(base, 'gone-4')
  const { sdk, view, read, emit } = setup({ stored: followed, tracked: [a, b] })
  view.rows.push(worktree('gone-4', gone, 'p1', 'demo'))
  await read()
  await emit('workspace.removed', { workspaceId: 'gone-4', kind: 'worktree', path: gone })
  assert.equal(runs(sdk, 'disconnect').length, 0)
})

test('the journal keeps only the last twenty entries', async () => {
  const { view, read, emit } = setup({ stored: followed, ...unconnected })
  for (let index = 0; index < 25; index += 1) {
    addRow(view, `bulk-${index}`)
    await emit('workspace.created', created(`bulk-${index}`))
  }
  const { journal } = await read()
  assert.equal(journal.length, 20)
  assert.equal(journal.at(-1).label, join(base, 'bulk-24'))
})

test('an event handler that cannot reach the CLI logs and does not raise', async () => {
  const events = {}
  const logged = []
  const orca = {
    host: { call: async name => ({ 'workspace.readContext': { workspaceId: 'w1' }, 'workspace.list': { workspaces: defaultRows() } }[name]) },
    storage: memoryStorage(followed), log: message => logged.push(message),
    events: { on: (name, handler) => (events[name] = handler, { dispose() {} }) },
    panels: { handle: () => ({ dispose() {} }) }
  }
  registerOtlp(orca, async () => { throw new Error('no CLI') }, { sleep: async () => {} })
  await events['workspace.created'](created('w1'))
  assert.deepEqual(logged, ['Could not handle workspace.created.'])
})

const gone = name => join(base, name)

test('reading the panel never forgets a workspace that is about to be removed', async () => {
  const path = gone('late-1')
  const { sdk, view, read, emit } = setup({ stored: managed('late-1', path), tracked: [a, b, path] })
  view.rows.push(worktree('late-1', path, 'p1', 'demo'))
  await read()
  view.rows.splice(view.rows.findIndex(row => row.id === 'late-1'), 1)
  await read() // the panel refreshes between the removal and its event
  await emit('workspace.removed', { workspaceId: 'late-1', kind: 'worktree', path: path + '::workspace:x' })
  assert.equal(runs(sdk, 'disconnect').length, 1)
})

test('only the workspaces of followed projects are remembered', async () => {
  const { storage, read } = setup({ stored: followed })
  await read()
  const ids = Object.keys((await storage.get('registry')) ?? {}).sort()
  assert.deepEqual(ids, ['w1', 'w2'])
})

test('a removal missed while the plugin was down is taken off the list when Orca changes', async () => {
  const path = gone('missed-1')
  const { sdk, view, read, emit, storage } = setup({ stored: managed('missed-1', path), tracked: [a, b, path] })
  view.rows.push(worktree('missed-1', path, 'p1', 'demo'))
  await read()
  view.rows.splice(view.rows.findIndex(row => row.id === 'missed-1'), 1)
  await emit('workspace.changed', {})
  assert.equal(runs(sdk, 'disconnect').length, 1)
  assert.equal((await storage.get('registry'))['missed-1'], undefined)
})

test('a workspace made while the plugin was down is added when Orca changes, once in a while', async () => {
  const { sdk, view, emit } = setup({ stored: followed })
  addRow(view, 'late-2')
  await emit('workspace.changed', {})
  assert.deepEqual(runs(sdk, 'analytics'), [['analytics', 'include', '--claude-otlp', join(base, 'late-2')]])
  addRow(view, 'late-3')
  await emit('workspace.changed', {})
  assert.equal(runs(sdk, 'analytics').length, 1)
})

test('a list Orca did not finish never removes anything', async () => {
  const path = gone('partial-1')
  const { sdk, view, read, emit } = setup({ stored: managed('partial-1', path), tracked: [a, b, path] })
  view.rows.push(worktree('partial-1', path, 'p1', 'demo'))
  await read()
  view.rows.splice(view.rows.findIndex(row => row.id === 'partial-1'), 1)
  view.truncated = true
  await emit('workspace.changed', {})
  assert.equal(runs(sdk, 'disconnect').length, 0)
})

test('a removed workspace inside another repository is kept, because the command would drop the repository', async () => {
  const inner = join(a, 'inner-ws')
  const { sdk, view, read, emit } = setup({ stored: managed('inner-1', inner), tracked: [a, b, inner] })
  view.rows.push(worktree('inner-1', inner, 'p1', 'demo'))
  await read()
  await emit('workspace.removed', { workspaceId: 'inner-1', kind: 'worktree', path: inner })
  assert.equal(runs(sdk, 'disconnect').length, 0)
  assert.deepEqual((await read()).journal.map(entry => [entry.kind, entry.detail]), [['kept', 'inside another repository']])
})

test('a removed workspace whose parent folder is gone is kept and its folders are not made again', async () => {
  const path = join(base, 'no-parent', 'ws')
  const { sdk, view, read, emit } = setup({ stored: managed('orphan-1', path), tracked: [a, b, path] })
  view.rows.push(worktree('orphan-1', path, 'p1', 'demo'))
  await read()
  await emit('workspace.removed', { workspaceId: 'orphan-1', kind: 'worktree', path })
  assert.equal(runs(sdk, 'disconnect').length, 0)
  assert.equal(existsSync(join(base, 'no-parent')), false)
  assert.deepEqual((await read()).journal.map(entry => [entry.kind, entry.detail]), [['kept', 'parent folder is gone']])
})

test('a removal the list does not show afterwards is recorded as failed', async () => {
  const path = gone('stuck-1')
  const { sdk, view, read, emit } = setup({ stored: managed('stuck-1', path), tracked: [a, b, path] })
  view.rows.push(worktree('stuck-1', path, 'p1', 'demo'))
  await read()
  const run = sdk.run
  sdk.run = async (args, cwd) => (args[0] === 'disconnect' ? (sdk.calls.push(['run', args, cwd]), { stdout: '{}' }) : run(args, cwd))
  await emit('workspace.removed', { workspaceId: 'stuck-1', kind: 'worktree', path })
  assert.deepEqual((await read()).journal.map(entry => [entry.kind, entry.detail]), [['failed', 'still tracked']])
  assert.equal(existsSync(path), false)
})

test('a failing command never puts its own output into the message', async () => {
  const { sdk, read, change } = setup({ tracked: [a] })
  const { project } = await read()
  sdk.run = async () => { throw Object.assign(new Error('Command failed: codemie secret-token'), { cmd: 'codemie', killed: true }) }
  const result = await change({ action: 'global', connector: 'claude', enabled: true, projectKey: project.key })
  assert.match(result.error, /could not apply the change/)
  assert.doesNotMatch(result.error, /secret-token/)
})

test('a change that is applied but cannot be read back is reported, not failed', async () => {
  const { sdk, read, change } = setup({ tracked: [a] })
  const { project } = await read()
  sdk.collectClaudeAnalyticsStatus = async () => { throw new Error('unreadable') }
  const result = await change({ action: 'global', connector: 'claude', enabled: true, projectKey: project.key })
  assert.equal(result.value, null)
})

test('switching a project on goes on past a path that fails and says how many', async () => {
  const { sdk, storage, read, change } = setup({ scope: 'project', tracked: [a] })
  const { project } = await read()
  const run = sdk.run
  sdk.run = async (args, cwd) => (args[3] === a ? Promise.reject(Object.assign(new Error('x'), { stderr: 'x' })) : run(args, cwd))
  const result = await change({ action: 'project', connector: 'claude', enabled: true, projectKey: project.key })
  assert.match(result.error, /1 of 2 paths/)
  assert.ok(runs(sdk, 'analytics').length >= 1)
  assert.deepEqual((await storage.get('follow')).p1, { claude: true })
})

test('both privacy settings invalidate session exports', async () => {
  let resets = 0
  const { read, change } = setup({ invalidateSessions: () => resets++ })
  const projectKey = (await read()).project.key
  await change({ action: 'reduction-project', on: true, projectKey })
  assert.equal(resets, 1)
  await change({ action: 'reduction-global', on: true })
  assert.equal(resets, 2)
})

test('mixed Copilot scopes target only the selected client and reject stale IDs', async () => {
  const { sdk, read, change } = setup({ copilot: {
    'copilot-chat-otlp': { connected: true, scope: 'user' },
    'copilot-cli-otlp': { connected: true, scope: 'project', trackedProjects: [a] }
  } })
  const input = { action: 'project', connector: 'copilot', projectKey: (await read()).project.key }
  assert.ok((await change({ ...input, enabled: true, clientId: 'unknown' })).error)
  assert.equal((await change({ ...input, enabled: false, clientId: 'copilot-chat-otlp' })).error, null)
  assert.equal((await change({ ...input, enabled: true, clientId: 'copilot-cli-otlp' })).error, null)
  assert.deepEqual(runs(sdk, 'analytics'), [
    ...[a, b].map(path => ['analytics', 'exclude', '--copilot-chat-otlp', path]),
    ...[a, b].map(path => ['analytics', 'include', '--copilot-cli-otlp', path])
  ])
})
