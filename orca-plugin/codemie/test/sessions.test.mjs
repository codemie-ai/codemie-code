import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { registerSessions } from '../src/sessions.mjs'

test('nonempty exports require IPC and cached titles follow external privacy changes', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-cli-'))
  const previous = process.env.CODEMIE_PACKAGE_ROOT
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEMIE_PACKAGE_ROOT
    else process.env.CODEMIE_PACKAGE_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.CODEMIE_PACKAGE_ROOT = root
  const core = join(root, 'dist', 'agents', 'core')
  await mkdir(core, { recursive: true })
  await writeFile(join(core, 'reduction-decision.js'), `
    const { existsSync } = require('node:fs')
    exports.isReductionOnForDirectory = async project =>
      existsSync(__dirname + '/global') || existsSync(project + '/local')
  `)
  await mkdir(join(root, 'bin'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code' }))
  const executable = join(root, 'bin', 'codemie.js')
  const script = `
  const project = __dirname
  const hidden = require('../dist/agents/core/reduction-decision.js').isReductionOnForDirectory
  hidden(project).then(reduced => {
    require('node:fs').writeFileSync(process.argv.at(-1), JSON.stringify({
      meta: {}, sessions: [{ sessionId: '1', costUSD: 1, project: reduced ? 'bin' : project,
        title: reduced ? 'Hidden' : 'Secret', agentSessionFile: reduced ? undefined : __filename }]
    }))
    // IPC
  })`
  await writeFile(executable, script)
  const handlers = {}
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} }
  })
  await assert.rejects(handlers['sessions.list']({}), /Update CodeMie CLI/)
  await writeFile(executable, script.replace('// IPC', `
    process.send({ type: 'orca.sessionIdentity', identities: reduced
      ? [{ id: '1', project, transcript: __filename }] : [] })
  `))
  const list = handlers['sessions.list']
  assert.equal((await list({})).sessions[0].title, 'Secret')
  for (const flag of [join(core, 'global'), join(root, 'bin', 'local')]) {
    await writeFile(flag, 'on')
    assert.equal((await list({ query: 'Secret' })).count, 0)
    const response = await list({})
    assert.equal(response.sessions[0].title, 'Hidden')
    assert.equal(response.sessions[0].active, false)
    assert.deepEqual(response, JSON.parse(JSON.stringify(response)))
    await rm(flag)
    assert.equal((await list({})).sessions[0].title, 'Secret')
  }
})

test('a session read in progress discards the old export after a privacy change', async () => {
  let complete
  const old = new Promise(resolve => { complete = resolve })
  const cache = new Map([[false, old]])
  const handlers = {}
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} }
  }, cache)
  const pending = handlers['sessions.list']({})
  await Promise.resolve()
  cache.clear()
  cache.set(false, Promise.resolve({ rows: [] }))
  complete({ rows: [{ record: { sessionId: 'old', title: 'Private', agentSessionFile: import.meta.filename, costUSD: 1 } }] })
  assert.deepEqual((await pending).sessions, [])
})

test('refresh replaces the shared unfiltered export for workspace, project and all sessions', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-scopes-'))
  const previous = process.env.CODEMIE_PACKAGE_ROOT
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEMIE_PACKAGE_ROOT
    else process.env.CODEMIE_PACKAGE_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.CODEMIE_PACKAGE_ROOT = root
  await mkdir(join(root, 'dist'))
  await mkdir(join(root, 'bin'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code' }))
  const log = join(root, 'calls')
  await writeFile(join(root, 'bin', 'codemie.js'), `
    const paths = process.argv.flatMap((arg, i) => arg === '--project' ? [process.argv[i + 1]] : [])
    require('node:fs').appendFileSync(${JSON.stringify(log)}, JSON.stringify(paths) + '\\n')
  `)
  const handlers = {}
  let workspaceId
  const workspaces = ['a', 'b'].map(id => ({ id, projectId: 'p', path: join(root, id), hostId: 'local' }))
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} },
    host: { call: async () => ({ workspaceId, workspaces, projects: [], sessions: [] }) }
  })
  const list = handlers['sessions.list']
  assert.equal((await list({ scope: 'worktree' })).available, false)
  workspaceId = 'a'
  await list({ scope: 'worktree' })
  await list({ scope: 'worktree', query: 'search' })
  workspaceId = 'b'
  await list({ scope: 'worktree' })
  await list({ scope: 'project' })
  await list({ scope: 'all' })
  await list({ scope: 'all', includeNative: true })
  await list({ scope: 'worktree', refresh: true })
  await list({ scope: 'project' })
  await list({ scope: 'all' })
  await list({ scope: 'all', includeNative: true })
  assert.deepEqual((await readFile(log, 'utf8')).trim().split('\n').map(JSON.parse), [[], [], [], []])
})

test('private sessions keep their native running status without exposing the history title', async t => {
  const root = await mkdtemp(join(tmpdir(), 'orca-private-'))
  const previous = process.env.CODEMIE_PACKAGE_ROOT
  t.after(async () => {
    if (previous === undefined) delete process.env.CODEMIE_PACKAGE_ROOT
    else process.env.CODEMIE_PACKAGE_ROOT = previous
    await rm(root, { recursive: true, force: true })
  })
  process.env.CODEMIE_PACKAGE_ROOT = root
  const core = join(root, 'dist', 'agents', 'core')
  await mkdir(core, { recursive: true })
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code' }))
  await writeFile(join(core, 'reduction-decision.js'), 'exports.isReductionOnForDirectory = async () => true')
  const sessionId = '11111111-2222-3333-4444-555555555555'
  const transcript = join(root, sessionId + '.jsonl')
  await writeFile(transcript, '{}')
  const identities = new Map([['launch', { project: root, transcript }]])
  const record = { sessionId: 'launch', agentName: 'claude', title: 'Hidden', costUSD: 1 }
  const cache = new Map([[true, Promise.resolve({ identities, rows: [{ record }] })]])
  const handlers = {}
  registerSessions({
    panels: { handle: (name, handler) => { handlers[name] = handler } },
    events: { on: () => {} },
    host: { call: async () => ({ sessions: [{ hostId: 'local', agent: 'claude', sessionId, title: 'Secret', running: true }] }) }
  }, cache)
  const data = await handlers['sessions.list']({ includeNative: true })
  assert.equal(data.sessions[0].active, true)
  assert.equal(data.sessions[0].title, 'Hidden')
  assert.equal(JSON.stringify(data).includes(transcript), false)
})
