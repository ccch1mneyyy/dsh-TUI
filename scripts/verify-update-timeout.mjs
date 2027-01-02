/** Run after compile: node scripts/verify-update-timeout.mjs
 * Actual updateTuiAndRestart + fake dsh installer. Isolated HOME/profile only.
 */
if (process.env.DSH_TUI_UPDATED_FROM !== undefined) {
  const { writeFileSync } = await import('node:fs')
  writeFileSync(process.env.UPDATE_REPLACEMENT_MARKER, 'unexpected replacement')
  process.exit(0)
}
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
const root = mkdtempSync(join(tmpdir(), 'update-timeout-'))
process.env.HOME = root
process.env.USERPROFILE = root
process.env.DSH_HOME = join(root, 'dsh')
// Include the real PowerShell/Add-Type cold start on Windows.
const timeoutMs = process.platform === 'win32' ? 15000 : 300
process.env.DSH_TUI_UPDATE_TIMEOUT_MS = String(timeoutMs)
process.env.UPDATE_REPLACEMENT_MARKER = join(root, 'replacement')
const bin = join(root, 'bin')
mkdirSync(bin)
const calls = join(root, 'calls')
writeFileSync(join(bin, 'fake.mjs'), `
import { appendFileSync } from 'node:fs'
appendFileSync(${JSON.stringify(calls)}, 'call\\n')
console.log('Done in 0.1s')
console.error("ENOENT: no such file or directory, scandir '/profile/dsh-tui_tmp_123_1/node_modules'")
setInterval(() => {}, 1000)
`)
if (process.platform === 'win32') {
  writeFileSync(join(bin, 'dsh.cmd'), '@echo off\r\nnode "%~dp0fake.mjs" %*\r\n')
} else {
  writeFileSync(join(bin, 'dsh'), '#!/bin/sh\nexec node "$(dirname "$0")/fake.mjs" "$@"\n')
  chmodSync(join(bin, 'dsh'), 0o755)
}
process.env.PATH = `${bin}${delimiter}${process.env.PATH}`
try {
  const { updateTuiAndRestart } = await import('../lib/types/update.js')
// An `unknown` plan is the real production state of a failed version check:
// it keeps the historical `--latest` installer path under test, which is all
// these scenarios exercise (installer recovery/timeout, not the three layers).
const installerOnlyPlan = {
  tui: { kind: 'unknown' },
  host: { kind: 'none', reason: 'disabled' },
  launcher: { kind: 'none', reason: 'disabled' },
  compatible: undefined,
  hostRange: undefined,
  currentHost: undefined,
  blocked: false,
}

  const started = Date.now()
  const result = await updateTuiAndRestart('preserved-session', 'dsh-tui', installerOnlyPlan)
  assert.deepEqual(result, { updateCode: 124, restartCode: 124 })
  assert.ok(Date.now() - started < timeoutMs + 12000, 'bounded timeout and cleanup')
  assert.equal(existsSync(process.env.UPDATE_REPLACEMENT_MARKER), false)
  assert.equal(readFileSync(calls, 'utf8'), 'call\n', 'timeout must never enter transient-race retry')
  const log = readFileSync(join(root, '.dsh-tui', 'restart.log'), 'utf8')
  assert.match(log, /"stage":"start"/)
  assert.match(log, /"stage":"timeout"/)
  assert.match(log, /"pid":\d+/)
  assert.match(log, /"lastOutputAt":\d+/)
  assert.match(log, /"category":"profile-install"/)
  assert.doesNotMatch(log, /restartTui/)
  // verify-update-notice drives the compiled handoff in a child for timeout,
  // rejection and signal cancellation, including the synchronous recovery line.
  console.log('PASS: real update Done->hang returns124, no retry/replacement, PID/category/last-output log')
} finally { rmSync(root, { recursive: true, force: true }) }
