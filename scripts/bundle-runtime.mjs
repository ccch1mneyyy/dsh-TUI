#!/usr/bin/env node
/**
 * bundle-runtime.mjs — Internal ESM bundling & code-splitting via esbuild.
 *
 * Emits `lib/bundle/` from `src/` with `packages: 'external'` so all npm,
 * React, `#tui-profile/*`, and host-provided `@deepseek-ai/*` packages stay
 * external bare specifiers (preserving PluginPackages hijack hooks and
 * singleton identity). A separate, private set of peers is available only to
 * the entry without a host. The one inlined dependency here is `wrap-ansi`: its installed copy is
 * patched through pnpm (`patches/wrap-ansi@10.0.2.patch`, CJK break
 * opportunities for #2287), and consumers never see this repo's pnpm config,
 * so the patched code is inlined into the shipped bundle. Its two runtime
 * dependencies stay external and are declared in package.json.
 *
 * `tsc -p tsconfig.json` still runs before this step so `lib/types/` keeps
 * full `.d.ts` declarations (shipped in npm) and `.js` outputs (used by local
 * repository CI harnesses).
 *
 * Invariants asserted on every build:
 *   1. `lib/bundle/force-production-react.js` is emitted standalone and is the
 *      VERY FIRST static import of both `lib/bundle/index.js` and
 *      `lib/bundle/dsh-adapter/host-entry.js` (so NODE_ENV is set before React
 *      or react-reconciler ever loads).
 *   2. Stage 1 `lib/bundle/dsh-adapter/host-entry.js` (and every local chunk it
 *      statically imports) has ZERO static imports of `react`, `react-reconciler`,
 *      `@deepseek-ai/*`, `yaml`, `zod`, `lodash-es`, or `semver`.
 *   3. The pnpm-patched `wrap-ansi` source is inlined into the bundle with no
 *      external `wrap-ansi` import left, and the inlined copy still has CJK
 *      break opportunities (so a build without the pnpm patch fails fast).
 */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const outDir = join(repoRoot, 'lib', 'bundle')
const requireFromRoot = createRequire(import.meta.url)

const ENTRY_POINTS = [
  // 15 JS package.json exports
  'src/index.ts',
  'src/working-activity.ts',
  'src/oauth.ts',
  'src/workspaces.ts',
  'src/command-trees.ts',
  'src/preset-patch.ts',
  'src/dsh-adapter/model-selection-settings.ts',
  'src/settings-sections.ts',
  'src/scenes.ts',
  'src/panels.ts',
  'src/extensions.ts',
  'src/plugin-host.ts',
  'src/api.ts',
  'src/jsx-runtime.ts',
  'src/dsh-adapter/invariant.ts',
  // 6 internal launcher / host / worker entry points
  'src/dsh-adapter/host-entry.ts',
  'src/dsh-adapter/plugin.ts',
  'src/update.ts',
  'src/dsh-adapter/migrate/entry.ts',
  'src/dsh-adapter/migrate/cli.ts',
  'src/ink/sixel-worker.ts',
]

rmSync(outDir, { recursive: true, force: true })

// Keep `force-production-react.js` as a separate side-effect module so esbuild
// never hoists external `react` imports above its `process.env.NODE_ENV` assignment.
const forceProductionReactPlugin = {
  name: 'keep-force-production-react-separate',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /(?:^|\/)force-production-react\.js$/ }, args => {
      const importerRel = relative(join(repoRoot, 'src'), args.importer).replaceAll('\\', '/')
      const depth = importerRel.includes('/') ? importerRel.split('/').length - 1 : 0
      const prefix = depth === 0 ? './' : '../'.repeat(depth)
      return { path: `${prefix}force-production-react.js`, external: true }
    })
  },
}

// Inline the pnpm-patched wrap-ansi so the published tarball carries the fix
// even though consumer installs resolve wrap-ansi from the registry.
const resolvedWrapAnsiPaths = new Set()
const inlinePatchedWrapAnsiPlugin = {
  name: 'inline-patched-wrap-ansi',
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /^wrap-ansi$/ }, args => {
      const resolved = requireFromRoot.resolve(args.path, { paths: [args.resolveDir] })
      resolvedWrapAnsiPaths.add(resolved)
      return { path: resolved }
    })
  },
}

const result = await build({
  absWorkingDir: repoRoot,
  entryPoints: ENTRY_POINTS,
  outdir: 'lib/bundle',
  outbase: 'src',
  bundle: true,
  splitting: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  jsx: 'automatic',
  packages: 'external',
  external: ['#tui-profile/*'],
  chunkNames: 'chunks/[name]-[hash]',
  metafile: true,
  logLevel: 'warning',
  plugins: [forceProductionReactPlugin, inlinePatchedWrapAnsiPlugin],
})

// Emit standalone `lib/bundle/force-production-react.js` directly from source.
await build({
  absWorkingDir: repoRoot,
  entryPoints: ['src/force-production-react.ts'],
  outfile: 'lib/bundle/force-production-react.js',
  bundle: false,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  logLevel: 'warning',
})

// ── Invariant 1: force-production-react.js must be the first import ─────────
// esbuild emits internal chunk imports ahead of external side-effect imports,
// which would evaluate `react` before `NODE_ENV` is forced to production.
// Hoist the side-effect pre-import to line 1 of both entries and assert it.
for (const [entryRel, expectedImport] of [
  ['lib/bundle/index.js', './force-production-react.js'],
  ['lib/bundle/dsh-adapter/host-entry.js', '../force-production-react.js'],
]) {
  const fullPath = join(repoRoot, entryRel)
  const original = readFileSync(fullPath, 'utf8')
  const escaped = expectedImport.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const stripped = original.replace(new RegExp(`^[ \\t]*import[ \\t]+['"]${escaped}['"];?[ \\t]*\\r?\\n`, 'gmu'), '')
  const hoisted = `import "${expectedImport}";\n${stripped}`
  writeFileSync(fullPath, hoisted)
  const firstImport = /^\s*import\s+(?:[^'"\n]*?from\s*)?['"]([^'"]+)['"]/mu.exec(hoisted)?.[1]
  if (firstImport !== expectedImport) {
    throw new Error(
      `bundle-runtime: ${entryRel} must have '${expectedImport}' as its first static import (found ${JSON.stringify(firstImport)})`,
    )
  }
}

// ── Invariant 2: Stage 1 host-entry static graph must stay peer/heavy-pkg free ─
const outputs = result.metafile.outputs
const forbiddenStage1 = [
  /^react(?:\/|$)/u,
  /^react-reconciler(?:\/|$)/u,
  /^@deepseek-ai\//u,
  /^yaml(?:\/|$)/u,
  /^zod(?:\/|$)/u,
  /^lodash-es(?:\/|$)/u,
  /^semver(?:\/|$)/u,
]

function walkStaticOutputs(startKey) {
  const localFiles = new Set()
  const externalImports = new Set()
  const queue = [startKey]
  while (queue.length > 0) {
    const key = queue.shift()
    if (localFiles.has(key)) continue
    localFiles.add(key)
    const info = outputs[key]
    if (info === undefined) continue
    for (const imp of info.imports) {
      if (imp.kind !== 'import-statement') continue
      if (imp.external) {
        externalImports.add(imp.path)
      } else if (outputs[imp.path] !== undefined) {
        queue.push(imp.path)
      }
    }
  }
  return { localFiles, externalImports }
}

const stage1 = walkStaticOutputs('lib/bundle/dsh-adapter/host-entry.js')
const stage1Violations = [...stage1.externalImports].filter(spec =>
  forbiddenStage1.some(pattern => pattern.test(spec)),
)
if (stage1Violations.length > 0) {
  throw new Error(
    `bundle-runtime: Stage 1 host-entry statically imports forbidden heavy/peer packages: ${stage1Violations.join(', ')}`,
  )
}

// Ensure ./api stays minimal (only zero-dep TUI_PANEL_API_VERSION)
const apiSurface = walkStaticOutputs('lib/bundle/api.js')
if (apiSurface.externalImports.size > 0 || apiSurface.localFiles.size > 2) {
  throw new Error(
    `bundle-runtime: lib/bundle/api.js pulled unexpected dependencies: local=${[...apiSurface.localFiles].join(',')} external=${[...apiSurface.externalImports].join(',')}`,
  )
}

// ── Invariant 3: patched wrap-ansi is inlined and still fixes CJK wrapping ──
if (resolvedWrapAnsiPaths.size !== 1) {
  throw new Error(
    `bundle-runtime: expected wrap-ansi to resolve from exactly one path, got ${resolvedWrapAnsiPaths.size}: ${[...resolvedWrapAnsiPaths].join(', ')}`,
  )
}
const [wrapAnsiPath] = resolvedWrapAnsiPaths
const wrapAnsiInputKey = Object.keys(result.metafile.inputs)
  .find(key => resolve(repoRoot, key) === resolve(wrapAnsiPath))
if (wrapAnsiInputKey === undefined) {
  throw new Error(`bundle-runtime: wrap-ansi input ${wrapAnsiPath} is missing from the bundle metafile`)
}
const externalWrapAnsiImports = []
for (const [outputKey, info] of Object.entries(outputs)) {
  for (const imp of info.imports) {
    if (imp.external && /^wrap-ansi(?:\/|$)/u.test(imp.path)) {
      externalWrapAnsiImports.push(`${outputKey} -> ${imp.path}`)
    }
  }
}
if (externalWrapAnsiImports.length > 0) {
  throw new Error(
    `bundle-runtime: lib/bundle still imports wrap-ansi externally: ${externalWrapAnsiImports.join(', ')}`,
  )
}
const wrapAnsiOutputs = Object.entries(outputs)
  .filter(([, info]) => (info.inputs?.[wrapAnsiInputKey]?.bytesInOutput ?? 0) > 0)
  .map(([outputKey]) => outputKey)
if (wrapAnsiOutputs.length === 0) {
  throw new Error(`bundle-runtime: wrap-ansi (${wrapAnsiInputKey}) was not inlined into any output chunk`)
}
const wrapAnsiModule = await import(pathToFileURL(wrapAnsiPath).href)
const wrapAnsiProbe = wrapAnsiModule.default('abcd 中文中文', 10, { trim: false })
if (wrapAnsiProbe !== 'abcd 中文\n中文') {
  throw new Error(
    `bundle-runtime: inlined wrap-ansi is not the CJK-patched copy (probe returned ${JSON.stringify(wrapAnsiProbe)})`,
  )
}

// Summary telemetry
const outputKeys = Object.keys(outputs)
const chunkKeys = outputKeys.filter(k => k.startsWith('lib/bundle/chunks/'))
const totalBytes = outputKeys.reduce((sum, key) => sum + outputs[key].bytes, 0)
const stage1Bytes = [...stage1.localFiles].reduce((sum, key) => sum + (outputs[key]?.bytes ?? 0), 0)
const pluginStatic = walkStaticOutputs('lib/bundle/dsh-adapter/plugin.js')
const pluginBytes = [...pluginStatic.localFiles].reduce((sum, key) => sum + (outputs[key]?.bytes ?? 0), 0)

// The published package has optional framework peers. A cold `npm i -g`
// therefore cannot even import plugin.js without DSH's resolver. Build only
// the screen's static peer closure, in ONE splitting build (one Cordis), not
// the CLI, host loader, DSH extensions, or another copy of the UI.
const localPeers = ['cordis', 'schemastery', 'dsh-atomic-write', 'dsh-llm', 'dsh-scope',
  'dsh-session', 'dsh-tool-ask-user', 'dsh-user-questions']
for (const spec of pluginStatic.externalImports) {
  if (spec.startsWith('@deepseek-ai/') && !localPeers.includes(spec.slice('@deepseek-ai/'.length))) {
    throw new Error(`bundle-runtime: unexpected framework peer on the screen's static path: ${spec}`)
  }
}
const local = await build({
  absWorkingDir: repoRoot,
  entryPoints: Object.fromEntries(localPeers.map(name => [name, requireFromRoot.resolve(`@deepseek-ai/${name}`)])),
  outdir: join(outDir, 'dsh-adapter', 'local-peers', 'lib'),
  platform: 'node', target: 'node22', format: 'esm', bundle: true, splitting: true, metafile: true,
})
// dsh-llm reads its own version with createRequire(import.meta.url)('../package.json').
// Preserve that relative layout without shadowing the TUI's package scope.
writeFileSync(join(outDir, 'dsh-adapter', 'local-peers', 'package.json'), JSON.stringify({
  type: 'module', version: requireFromRoot('@deepseek-ai/dsh-llm/package.json').version,
}))
for (const output of Object.values(local.metafile.outputs)) {
  for (const dep of output.imports) {
    if (dep.external && !dep.path.startsWith('node:')) throw new Error(`bundle-runtime: unbundled local peer dependency: ${dep.path}`)
  }
}

// Write a small build summary marker only if explicitly requested via env (never pollutes default builds).
if (process.env.DSH_TUI_BUNDLE_METAFILE) {
  mkdirSync(dirname(process.env.DSH_TUI_BUNDLE_METAFILE), { recursive: true })
  writeFileSync(process.env.DSH_TUI_BUNDLE_METAFILE, JSON.stringify(result.metafile, null, 2))
}

console.log(
  `bundle-runtime OK: ${ENTRY_POINTS.length + 1} entries + ${chunkKeys.length} chunks (${outputKeys.length + 1} files, ${(totalBytes / 1024 / 1024).toFixed(2)} MiB) | `
  + `Stage 1 host-entry: ${stage1.localFiles.size} file(s) (${(stage1Bytes / 1024).toFixed(1)} KiB), ${stage1.externalImports.size} ext | `
  + `Stage 3 plugin static: ${pluginStatic.localFiles.size} file(s) (${(pluginBytes / 1024).toFixed(1)} KiB), ${pluginStatic.externalImports.size} ext`,
)
