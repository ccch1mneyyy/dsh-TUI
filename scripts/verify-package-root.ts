/**
 * Unit regression for `src/utils/packageRoot.ts` (`findPackageRoot`).
 *
 * Verifies depth-independent resolution across `src/`, `lib/types/...`,
 * `lib/bundle/chunks/...`, foreign nested `package.json` shadowing, and
 * foreign-only trees.
 *
 * Run: node --import tsx/esm scripts/verify-package-root.ts
 */
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { findPackageRoot } from '../src/utils/packageRoot.js'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

// 1. Live repository layout
check('resolves repo root from default import.meta.url', findPackageRoot() === repoRoot, findPackageRoot())
check(
  'resolves repo root from deep lib/bundle/chunks path',
  findPackageRoot(pathToFileURL(join(repoRoot, 'lib', 'bundle', 'chunks', 'chunk-abc.js'))) === repoRoot,
)
check(
  'resolves repo root from deep lib/types/components/sidePanel/companion path',
  findPackageRoot(pathToFileURL(join(repoRoot, 'lib', 'types', 'components', 'sidePanel', 'companion', 'skins.js'))) === repoRoot,
)

// 2. Synthetic layouts in tmpdir
const scratch = mkdtempSync(join(tmpdir(), 'verify-package-root-'))
try {
  // Foreign nested package.json must be skipped in favor of enclosing dsh-tui root
  const pkgRoot = join(scratch, 'pkg')
  mkdirSync(join(pkgRoot, 'lib', 'bundle', 'chunks'), { recursive: true })
  writeFileSync(join(pkgRoot, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.20.2' }))
  writeFileSync(join(pkgRoot, 'lib', 'package.json'), JSON.stringify({ name: 'foreign-nested', version: '9.9.9' }))
  check(
    'skips nearer foreign package.json and finds enclosing dsh-tui root',
    findPackageRoot(pathToFileURL(join(pkgRoot, 'lib', 'bundle', 'chunks', 'shared.js'))) === pkgRoot,
  )

  // Foreign-only tree must yield undefined
  const foreignRoot = join(scratch, 'foreign')
  mkdirSync(join(foreignRoot, 'lib', 'types'), { recursive: true })
  writeFileSync(join(foreignRoot, 'package.json'), JSON.stringify({ name: 'other-package', version: '1.0.0' }))
  check(
    'returns undefined when no enclosing dsh-tui package.json exists',
    findPackageRoot(pathToFileURL(join(foreignRoot, 'lib', 'types', 'update.js'))) === undefined,
  )

  // Malformed JSON at a deeper level does not crash ascent
  const corruptNested = join(scratch, 'corrupt')
  mkdirSync(join(corruptNested, 'lib', 'bundle'), { recursive: true })
  writeFileSync(join(corruptNested, 'package.json'), JSON.stringify({ name: '@deepseek-harness-tui/dsh-tui', version: '0.20.2' }))
  writeFileSync(join(corruptNested, 'lib', 'package.json'), '{not json')
  check(
    'ignores unreadable/corrupt nested package.json and keeps ascending',
    findPackageRoot(pathToFileURL(join(corruptNested, 'lib', 'bundle', 'index.js'))) === corruptNested,
  )
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

console.log(`\nverify-package-root OK (${passed} checks)`)
