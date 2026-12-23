#!/usr/bin/env node

/**
 * Bundles `codemie hook` into one self-contained ESM file, dist/cli/hook.bundle.mjs.
 *
 * An agent starts the hook on every tool call, twice (before and after), and it must answer inside the agent's hook
 * timeout. Its unbundled module graph is about 700 files; on a slow file system (a sandbox) opening them dominates the
 * run (4-9 s there against 0.3 s on a laptop). One bundle is one read. bin/codemie.js and dist/cli/index.js run the
 * bundle for `hook` when it exists and fall back to the unbundled entry (src/cli/hook-entry.ts) when it does not.
 *
 * The entry is the TypeScript source (src/cli/hook-bundle-entry.ts): esbuild transpiles it and resolves the `@/*` alias
 * from tsconfig.json, so this step needs no tsc output. Packages are bundled in as well, except the ones that cannot be
 * (native addons), which stay external and resolve from node_modules next to the package as before.
 */

import * as esbuild from 'esbuild';
import { fileURLToPath } from 'url';
import { dirname, join, relative, sep } from 'path';
import { readFile } from 'fs/promises';
import { readdirSync, rmSync, statSync } from 'fs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = join(__dirname, '..');
const distCli = join(rootDir, 'dist/cli');

/**
 * The package's own sources find their assets and sibling scripts relative to `import.meta.url` (bin/proxy-daemon.js,
 * bin/sso-login.js, the bundled prices, tips.json, ...). In the bundle that URL is the bundle's, so every one of them
 * would point to the wrong place. This pins each source file's `import.meta.url` to the URL of the file tsc emits for it
 * (dist/<same path>.js), which is where the same code finds those files when it runs unbundled. Packages from
 * node_modules are left as they are.
 */
const keepSourceUrl = {
  name: 'keep-source-url',
  setup(build) {
    build.onLoad({ filter: /[\\/]src[\\/].*\.ts$/ }, async args => {
      const source = await readFile(args.path, 'utf-8');
      if (!source.includes('import.meta.url')) return undefined;
      const emitted = join(rootDir, 'dist', relative(join(rootDir, 'src'), args.path).replace(/\.ts$/, '.js'));
      const target = relative(join(rootDir, 'dist/cli'), emitted).split(sep).join('/');
      return { contents: source.replaceAll('import.meta.url', `new URL(${JSON.stringify(target)}, import.meta.url).href`), loader: 'ts' };
    });
  },
};

// Earlier builds' chunks go first, so dist/cli never carries chunks no entry names any more.
for (const name of readdirSync(distCli)) if (/^hook\.chunk-.*\.mjs$/.test(name)) rmSync(join(distCli, name));

const result = await esbuild.build({
  entryPoints: [join(rootDir, 'src/cli/hook-bundle-entry.ts')],
  outdir: distCli,
  // dist/cli/hook.bundle.mjs is what the launchers run; its chunks sit next to it, so the `import.meta.url` pinning
  // below (relative to dist/cli) holds for every file of the bundle.
  entryNames: 'hook.bundle',
  chunkNames: 'hook.chunk-[hash]',
  outExtension: { '.js': '.mjs' },
  // A dynamic import() becomes a chunk loaded only when it runs: the OTLP path of a hook loads about a tenth of the code.
  splitting: true,
  bundle: true,
  // Whitespace and syntax only: identifiers keep their names (an error's or a class's `name` is read at run time).
  minifyWhitespace: true,
  minifySyntax: true,
  treeShaking: true,
  metafile: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  tsconfig: join(rootDir, 'tsconfig.json'),
  // Prefer a package's ES build: a UMD `main` (jsonc-parser) requires its own files through a call esbuild cannot follow.
  mainFields: ['module', 'main'],
  // Bundled CommonJS packages call require(); ESM has none. (__dirname and __filename are not provided: the project's
  // own sources declare them, and a package that reads them for an asset path would break in a bundle anyway.)
  banner: {
    js: [
      "import { createRequire as __codemieCreateRequire } from 'node:module';",
      'const require = __codemieCreateRequire(import.meta.url);',
    ].join('\n'),
  },
  plugins: [keepSourceUrl],
  logLevel: 'warning',
  // A native addon: it loads its .node file relative to itself, so it stays a runtime import (already lazy and optional).
  external: ['keytar'],
});

// What a hook loads when it starts: the entry and the chunks it imports statically (the rest load on demand).
const outputs = result.metafile.outputs;
const entryPath = Object.keys(outputs).find(path => path.endsWith('hook.bundle.mjs'));
const loaded = new Set();
for (const queue = [entryPath]; queue.length > 0; ) {
  const path = queue.pop();
  if (loaded.has(path)) continue;
  loaded.add(path);
  for (const edge of outputs[path].imports) if (edge.kind === 'import-statement' && !edge.external) queue.push(edge.path);
}
const kb = bytes => `${Math.round(bytes / 1024)} KB`;
const size = paths => [...paths].reduce((total, path) => total + statSync(join(rootDir, path)).size, 0);
console.log(`Hook bundled successfully! Loaded at start: ${loaded.size} files, ${kb(size(loaded))} (all ${Object.keys(outputs).length} files: ${kb(size(Object.keys(outputs)))})`);
