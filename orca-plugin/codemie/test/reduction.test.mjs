import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { after, test } from 'node:test'

import {
  ReductionError, projectRoots, readReduction, reductionSupported, setGlobalReduction, setProjectReduction
} from '../src/reduction.mjs'

const base = mkdtempSync(join(tmpdir(), 'orca-reduction-'))
after(() => rmSync(base, { recursive: true, force: true }))

const home = join(base, 'home')
const repo = name => {
  const root = join(base, name)
  mkdirSync(join(root, '.git'), { recursive: true })
  mkdirSync(join(root, 'src'), { recursive: true })
  return root
}
const a = repo('a')
const b = repo('b')
const folder = join(base, 'folder')
mkdirSync(folder, { recursive: true })

const configOf = root => join(root, '.codemie', 'codemie-cli.config.json')

// An in-memory stand-in for CodeMie's reduction helpers, keyed by config file.
function fakeApi({ global = 'off', projects = {}, listed = [], protobuf = false } = {}) {
  const flags = new Map([[join(home, 'codemie-cli.config.json'), global]])
  for (const [root, state] of Object.entries(projects)) flags.set(configOf(root), state)
  const calls = []
  const api = {
    calls, flags, listed,
    getCodemiePath: name => join(home, name),
    canonicalizePath: async path => path,
    // Resolves a path inside one of the two repositories to its root.
    resolveProjectRoot: start => {
      let current = start
      while (true) {
        if ([a, b].includes(current)) return current
        const parent = dirname(current)
        if (parent === current) return start
        current = parent
      }
    },
    readReductionFlag: async file => flags.get(file) ?? 'off',
    writeGlobalReductionFlag: async on => {
      calls.push(['global', on])
      flags.set(join(home, 'codemie-cli.config.json'), on ? 'on' : 'off')
    },
    writeProjectReductionFlag: async root => {
      calls.push(['write', root])
      flags.set(configOf(root), 'on')
    },
    removeProjectReductionFlag: async root => {
      calls.push(['remove', root])
      flags.delete(configOf(root))
      return false
    },
    addOptedInProject: async root => { calls.push(['list+', root]) },
    removeOptedInProject: async root => { calls.push(['list-', root]) },
    addProjectConfigVersion: async root => { calls.push(['version', root]); return true },
    readOptedInProjects: async () => listed,
    isClaudeCodeOtlpOnProtobuf: async () => protobuf
  }
  return api
}

test('reductionSupported needs every helper', () => {
  assert.equal(reductionSupported(fakeApi()), true)
  const api = fakeApi()
  delete api.removeOptedInProject
  assert.equal(reductionSupported(api), false)
  assert.equal(reductionSupported(null), false)
})

test('projectRoots keeps repository roots only and merges their worktree folders', async () => {
  const api = fakeApi()
  assert.deepEqual(await projectRoots(api, [a, join(a, 'src'), b, folder, base]), [a, b])
  assert.deepEqual(await projectRoots(api, undefined), [])
})

test('projectRoots skips a root whose config is the global one', async () => {
  const api = fakeApi()
  api.getCodemiePath = name => join(a, '.codemie', name)
  assert.deepEqual(await projectRoots(api, [a, b]), [b])
})

test('readReduction reports the global flag, the project and the other opted-in projects', async () => {
  const api = fakeApi({ projects: { [a]: 'on', [b]: 'on' }, listed: [a, b, join(base, 'other'), join(base, 'another')] })
  assert.deepEqual(await readReduction(api, [a, b]), {
    global: 'off', project: { mode: 'on', repositories: 2 }, others: ['another', 'other'], protobuf: false
  })
})

test('readReduction combines the repositories of a project', async () => {
  const cases = [
    [{ [a]: 'on', [b]: 'off' }, 'mixed'],
    [{ [a]: 'off', [b]: 'off' }, 'off'],
    [{ [a]: 'on', [b]: 'unreadable' }, 'unreadable']
  ]
  for (const [projects, mode] of cases) {
    const reduction = await readReduction(fakeApi({ projects }), [a, b])
    assert.equal(reduction.project.mode, mode)
  }
})

test('readReduction has no project part for a folder without repositories', async () => {
  const reduction = await readReduction(fakeApi({ global: 'on' }), [folder])
  assert.equal(reduction.global, 'on')
  assert.equal(reduction.project, null)
})

test('readReduction passes an unreadable project list and the protobuf warning through', async () => {
  const api = fakeApi({ protobuf: true })
  api.readOptedInProjects = async () => 'unreadable'
  const reduction = await readReduction(api, [a])
  assert.equal(reduction.others, 'unreadable')
  assert.equal(reduction.protobuf, true)
})

test('readReduction is null when this CLI cannot hide prompts', async () => {
  const api = fakeApi()
  delete api.readOptedInProjects
  assert.equal(await readReduction(api, [a]), null)
})

test('readReduction treats a failing protobuf probe as no warning', async () => {
  const api = fakeApi()
  api.isClaudeCodeOtlpOnProtobuf = async () => { throw new Error('boom') }
  assert.equal((await readReduction(api, [a])).protobuf, false)
})

test('setProjectReduction turns it on in every repository and records each in the list', async () => {
  const api = fakeApi()
  await setProjectReduction(api, true, [a, join(a, 'src'), b])
  assert.deepEqual(api.calls, [['write', a], ['list+', a], ['write', b], ['list+', b]])
})

test('setProjectReduction stops at the first failure and writes nothing after it', async () => {
  const api = fakeApi()
  api.writeProjectReductionFlag = async root => {
    if (root === b) throw new Error('disk full')
    api.calls.push(['write', root])
  }
  await assert.rejects(setProjectReduction(api, true, [a, b]), /disk full/)
  assert.deepEqual(api.calls, [['write', a], ['list+', a]])
})

test('setProjectReduction turns it off by removing the setting, never writing false', async () => {
  const api = fakeApi({ projects: { [a]: 'on', [b]: 'off' } })
  await setProjectReduction(api, false, [a, b])
  assert.deepEqual(api.calls, [['remove', a], ['list-', a], ['list-', b]])
  assert.equal(api.flags.get(configOf(a)), undefined)
})

test('setProjectReduction cannot turn it off while it is on for all projects', async () => {
  const api = fakeApi({ global: 'on', projects: { [a]: 'on' } })
  await assert.rejects(setProjectReduction(api, false, [a]), error => {
    assert.ok(error instanceof ReductionError)
    assert.match(error.message, /all projects/)
    return true
  })
  assert.deepEqual(api.calls, [])
})

test('setProjectReduction leaves everything alone when a project file is unreadable', async () => {
  const api = fakeApi({ projects: { [a]: 'on', [b]: 'unreadable' } })
  await assert.rejects(setProjectReduction(api, false, [a, b]), /not valid JSON/)
  assert.deepEqual(api.calls, [])
})

test('setProjectReduction needs a repository to hold the setting', async () => {
  await assert.rejects(setProjectReduction(fakeApi(), true, [folder]), /no repository/)
})

test('setGlobalReduction on keeps project files that hold the setting readable', async () => {
  const api = fakeApi({ projects: { [a]: 'on', [b]: 'off' } })
  await setGlobalReduction(api, true, [a, b])
  assert.deepEqual(api.calls, [['global', true], ['version', a]])
})

test('setGlobalReduction off stores an explicit false and leaves project settings', async () => {
  const api = fakeApi({ global: 'on', projects: { [a]: 'on' } })
  await setGlobalReduction(api, false, [a])
  assert.deepEqual(api.calls, [['global', false]])
  assert.equal(api.flags.get(configOf(a)), 'on')
})

test('the setters refuse an unsupported CLI', async () => {
  const api = fakeApi()
  delete api.writeGlobalReductionFlag
  await assert.rejects(setGlobalReduction(api, true, [a]), ReductionError)
  await assert.rejects(setProjectReduction(api, true, [a]), ReductionError)
})

test('project names shown for other projects are folder names, not paths', async () => {
  const reduction = await readReduction(fakeApi({ listed: [join(base, 'deep', 'nested', 'secret-client')] }), [a])
  assert.deepEqual(reduction.others, ['secret-client'])
  assert.equal(reduction.others.every(name => name === basename(name)), true)
})
