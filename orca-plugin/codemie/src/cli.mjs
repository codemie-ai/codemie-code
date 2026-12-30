import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { access, constants, readFile, readdir, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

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
    const path = join(dir, process.platform === 'win32' && name === 'claude' ? 'claude.exe' : name)
    if (await access(path, constants.X_OK).then(() => true, () => false)) return path
  }
  return null
}

const runFile = promisify(execFile)
const supportedNode = version => Number(/^v(\d+)\./.exec(version)?.[1]) >= 20

// Desktop PATH can put an old system Node ahead of the user's version manager.
export async function analyticsNode() {
  const name = process.platform === 'win32' ? 'node.exe' : 'node'
  for (const dir of await searchDirectories()) {
    const path = join(dir, name)
    const result = await runFile(path, ['--version'], {
      timeout: 1500, windowsHide: true, maxBuffer: 1024
    }).catch(() => null)
    if (result && supportedNode(result.stdout)) return path
  }
  if (supportedNode(process.version)) return process.execPath
  throw new ProfileError('CodeMie analytics requires Node.js 20 or later.')
}

async function install(root, executable) {
  const built = await access(join(root, 'dist'), constants.R_OK).then(() => true, () => false)
  if (!built) return null
  const pkg = await readFile(join(root, 'package.json'), 'utf8').then(JSON.parse).catch(() => null)
  return pkg?.name === packageName ? { root, executable, version: String(pkg.version ?? '') } : null
}

// The package root the CLI recorded for this plugin in `<CODEMIE_HOME or ~/.codemie>/orca-plugin.json`
// (`{ "packageRoot": "..." }`). A missing, unparsable or malformed marker is no marker.
async function markedRoot() {
  const home = process.env.CODEMIE_HOME || join(homedir(), '.codemie')
  const marker = await readFile(join(home, 'orca-plugin.json'), 'utf8').then(JSON.parse).catch(() => null)
  return typeof marker?.packageRoot === 'string' && marker.packageRoot ? marker.packageRoot : null
}

// Explicit root and installer marker take precedence. When checking the bundled
// plugin directly, use its own build before unrelated installations on PATH.
export async function* codeMieInstalls() {
  const seen = new Set()
  const bundled = dirname(fileURLToPath(new URL('../../../package.json', import.meta.url)))
  const local = join(bundled, 'orca-plugin', 'codemie', 'src', 'cli.mjs') === fileURLToPath(import.meta.url)
  for (const root of [process.env.CODEMIE_PACKAGE_ROOT, await markedRoot(), local && bundled]) {
    if (!root || seen.has(root)) continue
    const found = await install(root, join(root, 'bin', 'codemie.js'))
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

// Use the same CLI as the export. Falling back to another installation could
// apply a different privacy policy to cached sessions.
export async function sessionReductionDecision() {
  for await (const found of codeMieInstalls()) {
    const file = join(found.root, 'dist', 'agents/core/reduction-decision.js')
    const { isReductionOnForDirectory } = await import(pathToFileURL(file).href)
    return isReductionOnForDirectory
  }
  throw new ProfileError('A compatible CodeMie CLI installation was not found.')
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
