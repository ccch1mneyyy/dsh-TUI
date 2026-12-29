/** The sanitizer's command-line entry must run from paths that need URL encoding. */
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const dir = mkdtempSync(join(tmpdir(), 'codex-fixture-cli-'))
try {
  const scripts = join(dir, 'with spaces 中文')
  const raw = join(dir, 'raw')
  const clean = join(dir, 'clean')
  for (const path of [scripts, raw, clean]) mkdirSync(path)
  const script = join(scripts, 'sanitize.mjs')
  copyFileSync(new URL('./lib/codex-fixture-sanitize.mjs', import.meta.url), script)
  const input = join(raw, 'sample.jsonl')
  const output = join(clean, 'sample.jsonl')
  writeFileSync(input, '{"url":"https://private.invalid/example"}\n')
  const run = (...args) => spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', timeout: 5000 })

  const rejected = run('--check', raw)
  assert.equal(rejected.status, 1, 'the CLI must reject an unscrubbed fixture instead of silently skipping its check')
  assert.match(rejected.stderr, /a URL host outside the allowlist/u)

  const written = run('--write', input, output)
  assert.equal(written.status, 0, written.stderr)
  assert.equal(readFileSync(output, 'utf8'), '{"url":"https://relay.invalid/example"}\n')

  const checked = run('--check', clean)
  assert.equal(checked.status, 0, checked.stderr)
  assert.match(checked.stdout, /codex fixture check OK \(1 files\)/u)
  console.log('verify-codex-fixture-cli OK (3 checks)')
} finally {
  rmSync(dir, { recursive: true, force: true })
}
