/**
 * Real ACP child launch through .cmd/.bat shims; Node 22.19+/24, no install/build.
 * Run: node scripts/verify-acp-windows-launch.mjs
 * Other hosts run the direct-Node control and explicitly report Windows NOT_RUN.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const directory = mkdtempSync(join(tmpdir(), 'verify-acp-launch-source-'))
const compiled = new Set()

// Match the existing native Windows runner: transform only the source closure
// into a disposable ESM tree. The production transport is not mocked or edited.
function compile(relative) {
  if (compiled.has(relative)) return
  compiled.add(relative)
  const source = readFileSync(join(repository, relative.replace(/\.js$/u, '.ts')), 'utf8')
  const code = stripTypeScriptTypes(source, { mode: 'transform' })
  for (const match of code.matchAll(/(?:from\s*|import\s*\()(['"])(\.[^'"]+\.js)\1/gu)) {
    compile(join(dirname(relative), match[2]))
  }
  const output = join(directory, relative)
  mkdirSync(dirname(output), { recursive: true })
  writeFileSync(output, code)
}

try {
  writeFileSync(join(directory, 'package.json'), '{"type":"module"}\n')
  const entry = 'scripts/lib/acp-windows-launch-checks.js'
  compile(entry)
  const { verifyAcpWindowsLaunch } = await import(pathToFileURL(join(directory, entry)).href)
  const checks = await verifyAcpWindowsLaunch()
  console.log(`verify:acp-windows-launch OK (${checks} checks)`)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
