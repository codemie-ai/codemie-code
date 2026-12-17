import { access, constants, readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

import { ProfileError } from './errors.mjs'

// Everything the plugin knows about where the CodeMie CLI is and how to reach into it. The plugin does not
// bundle the CLI: it finds an installed one, imports modules from its dist/ and runs its commands. No other
// file names a path inside the CLI package or scans for an executable.

export const packageName = '@codemieai/code'

// Where a command-line tool may be, including the places a desktop app does not search by itself.
export async function searchDirectories() {
  const home = homedir()
  const nvm = join(process.env.NVM_DIR || join(home, '.nvm'), 'versions', 'node')
  const versions = await readdir(nvm).catch(() => [])
  versions.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
  return [...new Set([
    ...(process.env.PATH ?? '').split(delimiter).filter(Boolean),
    join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    ...versions.map(version => join(nvm, version, 'bin'))
  ])]
}

export async function findExecutable(name) {
  for (const dir of await searchDirectories()) {
    const path = join(dir, name)
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path
  }
  return null
}

async function install(root, executable) {
  const pkg = await readFile(join(root, 'package.json'), 'utf8').then(JSON.parse).catch(() => null)
  return pkg?.name === packageName ? { root, executable, version: String(pkg.version ?? '') } : null
}

// The installed CodeMie CLIs, best first. `CODEMIE_PACKAGE_ROOT` names one explicitly (the CLI's own installer
// sets it), then every `codemie` found on the usual paths, each checked to be this package.
export async function* codeMieInstalls() {
  const seen = new Set()
  const explicit = process.env.CODEMIE_PACKAGE_ROOT
  if (explicit) {
    const found = await install(explicit, join(explicit, 'bin', 'codemie.js'))
    if (found) {
      seen.add(found.root)
      yield found
    }
  }
  for (const dir of await searchDirectories()) {
    const executable = await realpath(join(dir, 'codemie')).catch(() => null)
    if (!executable) continue
    const found = await install(dirname(dirname(executable)), executable)
    if (!found || seen.has(found.root)) continue
    seen.add(found.root)
    yield found
  }
}

export async function codeMieExecutable() {
  for await (const found of codeMieInstalls()) return found.executable
  throw new ProfileError('A compatible CodeMie CLI installation was not found.')
}

// Runs `load(importDist, install)` against each installed CLI until one loads: a stale or incompatible
// installation must not hide a working one. `importDist('utils/config.js')` imports from that package's dist/.
export async function loadFromCodeMie(load) {
  for await (const found of codeMieInstalls()) {
    const importDist = path => import(pathToFileURL(join(found.root, 'dist', path)).href)
    try {
      return await load(importDist, found)
    } catch {
      // Try the next installation.
    }
  }
  throw new ProfileError('A compatible CodeMie CLI installation was not found.')
}
