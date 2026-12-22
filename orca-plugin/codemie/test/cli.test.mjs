import assert from 'node:assert/strict'
import { cp, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import fsPromises from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, afterEach, before, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const pluginRoot = dirname(dirname(fileURLToPath(import.meta.url)))
const touched = ['CODEMIE_PACKAGE_ROOT', 'CODEMIE_HOME', 'PATH', 'NVM_DIR', 'HOME', 'USERPROFILE']
const saved = Object.fromEntries(touched.map(key => [key, process.env[key]]))
const temp = []
let cli

async function tempDir(name) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), `${name}-`)))
  temp.push(dir)
  return dir
}

// A package root the discovery accepts: right package name, and a dist/ unless `built` is false.
async function fakePackage(name, { built = true } = {}) {
  const root = await tempDir(name)
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@codemieai/code', version: '9.9.9' }))
  if (built) await mkdir(join(root, 'dist'))
  return root
}

async function writeMarker(home, content) {
  await mkdir(home, { recursive: true })
  await writeFile(join(home, 'orca-plugin.json'), typeof content === 'string' ? content : JSON.stringify(content))
}

async function found() {
  const installs = []
  for await (const install of cli.codeMieInstalls()) installs.push(install)
  return installs
}

before(async () => {
  // The plugin copy lives outside the package, so nothing resolves relative to the repository.
  const copy = await tempDir('plugin-copy')
  await cp(join(pluginRoot, 'src'), join(copy, 'src'), { recursive: true })
  cli = await import(pathToFileURL(join(copy, 'src', 'cli.mjs')).href)
})

afterEach(() => {
  for (const key of touched) {
    if (saved[key] === undefined) delete process.env[key]
    else process.env[key] = saved[key]
  }
})

after(async () => {
  await Promise.all(temp.map(dir => rm(dir, { recursive: true, force: true })))
})

// Nothing on PATH, a fake home and no nvm: only the env var and the marker can find a CLI.
async function isolate() {
  const home = await tempDir('home')
  delete process.env.CODEMIE_PACKAGE_ROOT
  process.env.PATH = ''
  process.env.HOME = home
  process.env.USERPROFILE = home
  process.env.NVM_DIR = join(home, 'no-nvm')
  const codemieHome = join(home, 'codemie-home')
  process.env.CODEMIE_HOME = codemieHome
  return codemieHome
}

test('resolves the CLI from the marker with no env var, from a plugin copy outside the package', async () => {
  const codemieHome = await isolate()
  const root = await fakePackage('pkg')
  await writeMarker(codemieHome, { packageRoot: root })

  const installs = await found()
  assert.equal(installs[0].root, root)
  assert.equal(installs[0].executable, join(root, 'bin', 'codemie.js'))
  assert.equal(installs[0].version, '9.9.9')
  assert.equal(await cli.codeMieExecutable(), join(root, 'bin', 'codemie.js'))
})

test('CODEMIE_PACKAGE_ROOT wins over the marker, and both are yielded once each', async () => {
  const codemieHome = await isolate()
  const fromEnv = await fakePackage('env')
  const fromMarker = await fakePackage('marker')
  process.env.CODEMIE_PACKAGE_ROOT = fromEnv
  await writeMarker(codemieHome, { packageRoot: fromMarker })

  assert.deepEqual((await found()).map(install => install.root), [fromEnv, fromMarker])

  await writeMarker(codemieHome, { packageRoot: fromEnv })
  assert.deepEqual((await found()).map(install => install.root), [fromEnv])
})

test('the marker comes before the PATH search', { skip: process.platform === 'win32' && 'needs a POSIX symlink' }, async () => {
  const codemieHome = await isolate()
  const onPath = await fakePackage('path-pkg')
  const bin = await tempDir('bin')
  await mkdir(join(onPath, 'bin'))
  await writeFile(join(onPath, 'bin', 'codemie.js'), '#!/usr/bin/env node\n', { mode: 0o755 })
  const { symlink } = await import('node:fs/promises')
  await symlink(join(onPath, 'bin', 'codemie.js'), join(bin, 'codemie'))
  process.env.PATH = bin
  const fromMarker = await fakePackage('marker')
  await writeMarker(codemieHome, { packageRoot: fromMarker })

  assert.deepEqual((await found()).map(install => install.root), [fromMarker, onPath])
})

// A global package with an active version folder, as a self-update leaves them.
async function versionedInstall(codemieHome, pointer = {}) {
  const globalRoot = await fakePackage('global')
  const versionRoot = join(codemieHome, 'versions', '10.0.0', 'node_modules', '@codemieai', 'code')
  await mkdir(join(versionRoot, 'dist'), { recursive: true })
  await mkdir(join(versionRoot, 'bin'))
  await writeFile(join(versionRoot, 'bin', 'codemie.js'), '')
  await writeFile(join(versionRoot, 'package.json'), JSON.stringify({
    name: '@codemieai/code', version: '10.0.0', bin: { codemie: './bin/codemie.js' }
  }))
  await writeFile(join(codemieHome, 'versions', 'active.json'), JSON.stringify({
    schema: 1, version: '10.0.0', globalDir: globalRoot, installedOver: '9.9.9', ...pointer
  }))
  await writeMarker(codemieHome, { packageRoot: globalRoot })
  return { globalRoot, versionRoot }
}

// Answers the Windows elevation probe with error `code` during `t` (GitHub's Windows runners are elevated),
// and the fallback for a machine without that disk with `folderCode`.
function answerElevationProbe(t, code, folderCode) {
  const { open, readdir } = fsPromises
  fsPromises.readdir = async (path, ...rest) => {
    if (!String(path).includes('GLOBALROOT')) return readdir(path, ...rest)
    if (folderCode) throw Object.assign(new Error(folderCode), { code: folderCode })
    return []
  }
  fsPromises.open = async (path, ...rest) => {
    if (!String(path).includes('PHYSICALDRIVE')) return open(path, ...rest)
    if (code) throw Object.assign(new Error(code), { code })
    return { close: async () => {} }
  }
  syncBuiltinESMExports()
  t.after(() => {
    Object.assign(fsPromises, { open, readdir })
    syncBuiltinESMExports()
  })
}

test('a global package runs through its stable entry and imports from the active version', async t => {
  answerElevationProbe(t, 'EPERM')
  const codemieHome = await isolate()
  const { globalRoot, versionRoot } = await versionedInstall(codemieHome)
  assert.deepEqual((await found())[0], {
    root: versionRoot, executable: join(globalRoot, 'bin', 'codemie.js'), version: '10.0.0'
  })
})

for (const [answer, code, handsOff, folderCode] of [
  ['refused', 'EPERM', true], ['granted (elevated)', undefined, false],
  ['unclear and the config folder is refused', 'ENOENT', true, 'EPERM'],
  ['unclear and the config folder opens', 'ENOENT', false],
  ['unclear and so is the config folder', 'ENOENT', false, 'ENOENT']
]) {
  test(`on Windows the version folder is ${handsOff ? 'used' : 'left alone'} when the elevation probe is ${answer}`, async t => {
    const { globalRoot, versionRoot } = await versionedInstall(await isolate())
    answerElevationProbe(t, code, folderCode)
    const { platform } = process
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true })
    t.after(() => Object.defineProperty(process, 'platform', { value: platform, configurable: true }))
    assert.equal((await found())[0].root, handsOff ? versionRoot : globalRoot)
  })
}

test('the global package itself is used when its entry would not hand off', async t => {
  answerElevationProbe(t, 'EPERM')
  const pointers = [
    { schema: 2 }, { version: '../10.0.0' }, { version: '11.0.0' }, { installedOver: '9.9.8' }, { globalDir: tmpdir() }
  ]
  for (const pointer of pointers) {
    const { globalRoot } = await versionedInstall(await isolate(), pointer)
    assert.equal((await found())[0].root, globalRoot, JSON.stringify(pointer))
  }
})

test('the global package itself is used for a CodeMie Connect bundle or a version without its entry', async t => {
  answerElevationProbe(t, 'EPERM')
  const connect = await versionedInstall(await isolate())
  await writeFile(join(connect.globalRoot, 'codemie-connect.json'), '{}')
  assert.equal((await found())[0].root, connect.globalRoot)

  const damaged = await versionedInstall(await isolate())
  await rm(join(damaged.versionRoot, 'bin', 'codemie.js'))
  assert.equal((await found())[0].root, damaged.globalRoot)
})

test('a missing marker falls through to the PATH search', async () => {
  await isolate()
  assert.deepEqual(await found(), [])
  await assert.rejects(cli.codeMieExecutable(), { message: /compatible CodeMie CLI/ })
})

test('an unparsable marker falls through', async () => {
  const codemieHome = await isolate()
  await writeMarker(codemieHome, '{ not json')
  assert.deepEqual(await found(), [])
  await writeMarker(codemieHome, { packageRoot: 42 })
  assert.deepEqual(await found(), [])
})

test('a stale marker (root without dist/) falls through', async () => {
  const codemieHome = await isolate()
  const stale = await fakePackage('stale', { built: false })
  await writeMarker(codemieHome, { packageRoot: stale })
  assert.deepEqual(await found(), [])

  await writeMarker(codemieHome, { packageRoot: join(stale, 'gone') })
  assert.deepEqual(await found(), [])
})

test('a bundled plugin can find its own CLI without a marker or PATH', async () => {
  await isolate()
  const root = await fakePackage('bundled')
  const src = join(root, 'orca-plugin', 'codemie', 'src')
  await cp(join(pluginRoot, 'src'), src, { recursive: true })
  const bundled = await import(pathToFileURL(join(src, 'cli.mjs')).href)
  assert.equal(await bundled.codeMieExecutable(), join(root, 'bin', 'codemie.js'))
})

test('analytics skips an older Node on PATH', { skip: process.platform === 'win32' }, async () => {
  await isolate()
  const old = await tempDir('old-node')
  const current = await tempDir('current-node')
  await writeFile(join(old, 'node'), '#!/bin/sh\necho v18.20.0\n', { mode: 0o755 })
  await writeFile(join(current, 'node'), '#!/bin/sh\necho v20.0.0\n', { mode: 0o755 })
  process.env.PATH = old + ':' + current
  assert.equal(await cli.analyticsNode(), join(current, 'node'))
})
