import { existsSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'

// Prompt reduction ("hide prompts in analytics") as `codemie setup` manages it: a flag in the global
// config, a flag in each project's committed `.codemie/codemie-cli.config.json`, and a list of opted-in
// projects in the CodeMie home. Reduction is on when the global flag or any project flag is on.

export class ReductionError extends Error {}

const projectConfig = root => join(root, '.codemie', 'codemie-cli.config.json')

export function reductionSupported(api) {
  return ['readReductionFlag', 'writeGlobalReductionFlag', 'writeProjectReductionFlag', 'removeProjectReductionFlag',
    'addOptedInProject', 'removeOptedInProject', 'readOptedInProjects', 'getCodemiePath']
    .every(name => typeof api?.[name] === 'function')
}

// A project's own setting lives in its repository: hooks read `.codemie` from the working folder up to the
// repository root. A folder that holds several repositories has no setting of its own, so only repository
// roots count. A root whose config file is the global one has no project setting either.
export async function projectRoots(api, paths) {
  const globalFile = resolve(api.getCodemiePath('codemie-cli.config.json'))
  const roots = new Set()
  for (const path of paths ?? []) {
    const root = await api.canonicalizePath(api.resolveProjectRoot(path))
    if (existsSync(join(root, '.git')) && resolve(projectConfig(root)) !== globalFile) roots.add(root)
  }
  return [...roots].sort()
}

function combine(states) {
  if (!states.length) return 'none'
  if (states.includes('unreadable')) return 'unreadable'
  if (states.every(state => state === 'on')) return 'on'
  if (states.every(state => state === 'off')) return 'off'
  return 'mixed'
}

export async function readReduction(api, paths) {
  if (!reductionSupported(api)) return null
  const globalState = await api.readReductionFlag(api.getCodemiePath('codemie-cli.config.json'))
  const roots = await projectRoots(api, paths)
  const states = await Promise.all(roots.map(async root => ({ root, state: await api.readReductionFlag(projectConfig(root)) })))
  const listed = await api.readOptedInProjects()
  const own = new Set(roots)
  // Other projects that opted in on their own: named so nothing stays on unnoticed after a global switch-off.
  const others = listed === 'unreadable' ? 'unreadable'
    : [...new Set(listed.filter(root => !own.has(root)))].map(root => basename(root)).sort()
  const protobuf = await Promise.resolve(api.isClaudeCodeOtlpOnProtobuf?.()).then(Boolean, () => false)
  return {
    global: globalState,
    project: roots.length ? { mode: combine(states.map(item => item.state)), repositories: roots.length } : null,
    others,
    protobuf
  }
}

export async function setGlobalReduction(api, on, paths) {
  if (!reductionSupported(api)) throw new ReductionError('This CodeMie CLI does not support hiding prompts. Update it first.')
  await api.writeGlobalReductionFlag(on)
  if (!on) return
  // As setup does: a project file that keeps the setting must stay readable by released CLIs.
  if (typeof api.addProjectConfigVersion !== 'function') return
  for (const root of await projectRoots(api, paths)) {
    if (await api.readReductionFlag(projectConfig(root)) === 'on') await api.addProjectConfigVersion(root)
  }
}

export async function setProjectReduction(api, on, paths) {
  if (!reductionSupported(api)) throw new ReductionError('This CodeMie CLI does not support hiding prompts. Update it first.')
  const roots = await projectRoots(api, paths)
  if (!roots.length) throw new ReductionError('This project has no repository to hold the setting.')
  const globalState = await api.readReductionFlag(api.getCodemiePath('codemie-cli.config.json'))
  if (on) {
    // The project is written first: if that fails nothing else has changed.
    for (const root of roots) {
      await api.writeProjectReductionFlag(root)
      await api.addOptedInProject(root)
    }
    return
  }
  if (globalState === 'unreadable') {
    throw new ReductionError('The CodeMie config file is not valid JSON, so prompts stay hidden. Fix or move it, then try again.')
  }
  if (globalState !== 'off') {
    throw new ReductionError('Prompts are hidden for all projects. Turn that off first.')
  }
  // Checked up front, so an unreadable file never leaves the project half switched.
  const states = await Promise.all(roots.map(async root => [root, await api.readReductionFlag(projectConfig(root))]))
  if (states.some(([, state]) => state === 'unreadable')) {
    throw new ReductionError('A project config file is not valid JSON, so prompts stay hidden. Fix or move it, then try again.')
  }
  for (const [root, state] of states) {
    // The project file is often committed: the setting is removed there, never set to false.
    if (state === 'on') await api.removeProjectReductionFlag(root)
    await api.removeOptedInProject(root)
  }
}
