import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { after, before, test } from 'node:test'

import { onRemoved, reconcile, setFollow } from '../src/follow.mjs'

let base
let keep
let gone

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'follow-test-')))
  keep = join(base, 'keep')
  gone = join(base, 'gone')
  await mkdir(keep)
  await mkdir(gone)
})

after(() => rm(base, { recursive: true, force: true }))

function setup({ rows, tracked, failDisconnect = false }) {
  const data = new Map()
  const state = { rows, tracked: [...tracked], runs: [] }
  const ctx = {
    storage: { get: async key => data.get(key), set: async (key, value) => void data.set(key, structuredClone(value)) },
    listWorkspaces: async () => ({ rows: state.rows, truncated: false }),
    label: path => path,
    now: () => 0,
    sleep: async () => {},
    api: {
      trackingRevision: async () => 'initial',
      canonicalizePath: async path => path,
      resolveProjectRoot: path => path,
      isPathInside: (path, root) => path === root || path.startsWith(root + sep),
      collectClaudeAnalyticsStatus: async () => ({
        hooksInstalled: true, scope: 'project', enabled: true, trackedProjects: state.tracked,
        excludedProjects: [], preferencesCorrupt: false
      }),
      run: async (args, cwd) => {
        state.runs.push([args, cwd])
        if (failDisconnect) throw new Error('boom')
        if (args[0] === 'disconnect') state.tracked = state.tracked.filter(path => path !== cwd)
      }
    }
  }
  return { ctx, state, data }
}

const row = (id, path) => ({ id, path, projectId: 'proj' })

async function follow(ctx) {
  await setFollow(ctx.storage, 'proj', 'claude', true)
}

test('a workspace Orca no longer lists is taken off and forgotten', async () => {
  const { ctx, state, data } = setup({ rows: [row('w1', keep)], tracked: [keep, gone] })
  await follow(ctx)
  await ctx.storage.set('registry', { w1: { path: keep, projectId: 'proj' }, w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await reconcile(ctx)
  assert.deepEqual(state.tracked, [keep])
  assert.deepEqual(Object.keys(data.get('registry')), ['w1'])
})

test('an empty list from Orca removes nothing', async () => {
  const { ctx, state, data } = setup({ rows: [], tracked: [keep, gone] })
  await follow(ctx)
  await ctx.storage.set('registry', { w1: { path: keep, projectId: 'proj' }, w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await reconcile(ctx)
  assert.deepEqual(state.tracked, [keep, gone])
  assert.deepEqual(Object.keys(data.get('registry')).sort(), ['w1', 'w2'])
})

test('a workspace still listed under another project is not removed', async () => {
  const { ctx, state, data } = setup({
    rows: [row('w1', keep), { id: 'w2', path: gone, projectId: 'other' }], tracked: [keep, gone]
  })
  await follow(ctx)
  await ctx.storage.set('registry', { w1: { path: keep, projectId: 'proj' }, w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await reconcile(ctx)
  assert.deepEqual(state.tracked, [keep, gone])
  assert.ok(data.get('registry').w2)
})

test('a failed removal stays remembered so a later pass retries it', async () => {
  const { ctx, state, data } = setup({ rows: [row('w1', keep)], tracked: [keep, gone], failDisconnect: true })
  await follow(ctx)
  await ctx.storage.set('registry', { w1: { path: keep, projectId: 'proj' }, w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await reconcile(ctx)
  assert.ok(data.get('registry').w2)

  const attempts = state.runs.filter(([args]) => args[0] === 'disconnect').length
  await reconcile(ctx)
  assert.equal(state.runs.filter(([args]) => args[0] === 'disconnect').length, attempts + 1)
})

test('onRemoved keeps a failed removal in the registry and forgets a successful one', async () => {
  const failing = setup({ rows: [], tracked: [keep, gone], failDisconnect: true })
  await follow(failing.ctx)
  await failing.ctx.storage.set('registry', { w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await onRemoved(failing.ctx, { workspaceId: 'w2' })
  assert.ok(failing.data.get('registry').w2)

  const working = setup({ rows: [], tracked: [keep, gone] })
  await follow(working.ctx)
  await working.ctx.storage.set('registry', { w2: { path: gone, projectId: 'proj', owned: ['claude'], revisions: { claude: 'initial' } } })
  await onRemoved(working.ctx, { workspaceId: 'w2' })
  assert.deepEqual(working.data.get('registry'), {})
  assert.deepEqual(working.state.tracked, [keep])
})

test('manual replacement of an automatically tracked path revokes removal rights', async () => {
  const { ctx, state } = setup({ rows: [row('w2', gone)], tracked: [keep] })
  await follow(ctx)
  await reconcile(ctx)
  assert.equal(state.runs[0][0][1], 'include')
  state.tracked = [keep, gone]
  ctx.api.trackingRevision = async () => 'manually-recreated'
  await reconcile(ctx)
  await onRemoved(ctx, { workspaceId: 'w2' })
  assert.equal(state.runs.length, 1)
  assert.deepEqual(state.tracked, [keep, gone])
})
