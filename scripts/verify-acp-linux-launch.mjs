/**
 * Native Linux ACP launch checks; Node 22.19+/24, no install/build.
 * Run: node scripts/verify-acp-linux-launch.mjs
 * A host pass covers only its actual architecture and environment, not proot.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const directory = mkdtempSync(join(tmpdir(), 'verify-acp-linux-source-'))
const compiled = new Set()

// Transform the production dependency closure into a disposable ESM tree.
// This follows the existing native process runner; no transport is mocked.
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
  const entry = 'scripts/lib/acp-linux-launch-checks.js'
  compile(entry)
  const { verifyAcpLinuxLaunch } = await import(pathToFileURL(join(directory, entry)).href)
  const checks = verifyAcpLinuxLaunch()
  console.log(`verify:acp-linux-launch ${process.platform === 'linux' ? 'OK' : 'NOT_RUN'} (${checks} checks; ${process.platform}/${process.arch}; Node ${process.version})`)
} finally {
  rmSync(directory, { recursive: true, force: true })
}
