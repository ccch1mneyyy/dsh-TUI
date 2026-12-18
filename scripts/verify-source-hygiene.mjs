/**
 * Check maintainable source inputs and product naming. This is a regression
 * guard, not a license audit or a proof of independent implementation.
 * Run: node scripts/verify-source-hygiene.mjs
 */
import { readdirSync, readFileSync } from 'node:fs'
import { resolve, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const ownPath = fileURLToPath(import.meta.url)
const collect = directory => readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
  const path = resolve(directory, entry.name)
  return entry.isDirectory() ? collect(path) : [path]
})
const rules = [
  ['private internal link', /anthropic\.slack\.com|slack\.com\/archives/],
  // The Claude backend spawns the real CLI and must set or scrub its env
  // (docs/agent-backend-design.md §4.3), so that backend, its maintainer
  // probes, its own regressions/fixtures (which assert the scrubbing) and
  // its design log may name those variables; everywhere else the rule keeps
  // guarding #804.
  ['foreign runtime environment variable', /CLAUDE_CODE_[A-Z_]+/, ['src/backends/claude/', 'scripts/probes/', 'scripts/verify-claude-', 'scripts/lib/claude-', 'scripts/verify-cli-discovery.ts', 'scripts/fixtures/claude/', 'docs/agent-backend-design.md']],
  ['embedded source map in source', /sourceMappingURL=data:/],
  ['compiler-generated component input', /(?:from\s*|import\s*\()['"]react\/compiler-runtime['"]|react\.early_return_sentinel|react\.memo_cache_sentinel/],
  ['retired helper namespace', /(?:src\/|\.\.\/|types\/)cc\/|cc\.d\.ts/],
  ['product comparison wording', /Claude Code[- ](?:style|风格)|mirroring Claude Code|ported CC|\bCC[- ](?:style|parity)|Claude-Code-identical/],
  // The barrel import drags all 640 lodash-es modules into the first frame;
  // per-path specifiers don't match since the quote must follow the name.
  ['lodash-es barrel import', /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]lodash-es['"]/],
  // Same for `semver` (root: 46 modules, per-function path: about a dozen).
  // Only `src/` ships, so maintainer scripts keep the root import.
  ['semver barrel import', /(?:from\s*|import\s*\(\s*|require\s*\(\s*|import\s+)['"]semver['"]/, ['docs/', 'scripts/']],
]
const files = ['src', 'scripts', 'docs'].flatMap(name => collect(resolve(root, name)))
  .filter(path => /\.(?:[cm]?[jt]sx?|md)$/.test(path) && path !== ownPath)
files.push(...['README.md', 'README_ZH.md', 'AGENTS.md', 'ADAPTER.md', 'package.json'].map(name => resolve(root, name)))
// Retired env naming is code-only: launcher and config files are scanned
// as code, while docs may still mention the old names in migration history.
// The harness home now follows the upstream default (~/.dsh), so run.ts and
// sync-profile.mjs no longer pin the early ~/.dsh-cc directory.
const codeFiles = ['src', 'scripts'].flatMap(name => collect(resolve(root, name)))
  .filter(path => /\.(?:[cm]?[jt]sx?)$/.test(path))
codeFiles.push(...['bin/dsh-tui.js', 'dsh-tui.cmd', 'cordis.yml', 'cordis.patch.yml'].map(name => resolve(root, name)))
const retiredNaming = /\b(?:CC_TUI_[A-Z_]+|DSH_CC_[A-Z_]+)\b/
const failures = []
for (const file of files) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  const path = relative(root, file).split(sep).join('/')
  const active = rules.filter(([, , exempt]) => !exempt?.some(prefix => path.startsWith(prefix)))
  for (const [index, line] of lines.entries()) {
    for (const [label, pattern] of active) {
      if (pattern.test(line)) failures.push(`${relative(root, file)}:${index + 1}: ${label}`)
    }
  }
}
for (const file of codeFiles) {
  const lines = readFileSync(file, 'utf8').split(/\r?\n/)
  for (const [index, line] of lines.entries()) {
    if (retiredNaming.test(line)) failures.push(`${relative(root, file)}:${index + 1}: retired env/dir naming`)
  }
}
if (failures.length) {
  console.error(failures.join('\n'))
  process.exitCode = 1
} else {
  console.log(`source hygiene passed (${files.length} files; provider IDs and documented migration aliases remain supported)`)
}
