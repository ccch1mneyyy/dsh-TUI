/** Host sandbox defaults; no SDK/CLI is started and no model is called.
 * Run: node --import tsx/esm scripts/verify-host-sandbox.ts */
import assert from 'node:assert/strict'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { resolveCodexStartOptions } from '../src/backends/codex/prefs.js'
import { CODEX_MODE_PARAMS } from '../src/backends/codex/modes.js'
import { flagSettingsForHost, writeFlagSettingsFile } from '../src/backends/claude/flag-settings.js'

test('known-unavailable sandbox changes only Codex defaults', () => {
  assert.deepEqual(resolveCodexStartOptions({}, {}, false), CODEX_MODE_PARAMS['full-access'])
  assert.deepEqual(resolveCodexStartOptions({}, {}), CODEX_MODE_PARAMS.auto)
  assert.deepEqual(resolveCodexStartOptions({}, {}, true), CODEX_MODE_PARAMS.auto)
})

test('explicit Codex prefs and config keep priority over host defaults', () => {
  for (const mode of ['read-only', 'auto', 'full-access'] as const) {
    assert.deepEqual(resolveCodexStartOptions({ mode }, {}, false), mode === 'auto'
      ? { approvalPolicy: 'untrusted', sandbox: 'danger-full-access' }
      : CODEX_MODE_PARAMS[mode])
  }
  assert.deepEqual(resolveCodexStartOptions({ mode: 'auto' }, {}, true), CODEX_MODE_PARAMS.auto)
  assert.deepEqual(resolveCodexStartOptions({}, { approval_policy: 'on-request', sandbox_mode: 'read-only' }, false), {})
  assert.deepEqual(resolveCodexStartOptions({}, { approval_policy: 'on-request' }, false), { sandbox: 'danger-full-access' })
  assert.deepEqual(resolveCodexStartOptions({}, { sandbox_mode: 'read-only' }, false), { approvalPolicy: 'never' })
  assert.deepEqual(resolveCodexStartOptions({}, undefined, false), {})
})

test('phone defaults leave an explicitly selected native permission profile alone', () => {
  for (const profile of [':read-only', 'project-review']) {
    assert.deepEqual(resolveCodexStartOptions({}, { default_permissions: profile }, false), {})
    assert.deepEqual(resolveCodexStartOptions({ mode: 'read-only' }, { default_permissions: profile }, false), CODEX_MODE_PARAMS['read-only'])
  }
})

test('Claude adds only the missing-dependency policy for a known-unavailable host', () => {
  const auth = { env: { ANTHROPIC_AUTH_TOKEN: 'fixture-token' } }
  assert.equal(flagSettingsForHost(undefined), undefined)
  assert.equal(flagSettingsForHost(undefined, true), undefined)
  assert.equal(flagSettingsForHost(auth), auth)
  assert.equal(flagSettingsForHost(auth, true), auth)
  assert.deepEqual(flagSettingsForHost(undefined, false), { sandbox: { failIfUnavailable: false } })
  assert.deepEqual(flagSettingsForHost(auth, false), { ...auth, sandbox: { failIfUnavailable: false } })
  assert.deepEqual(auth, { env: { ANTHROPIC_AUTH_TOKEN: 'fixture-token' } })
})

test('Claude private flag file preserves the sandbox fallback beside auth env', () => {
  const settings = { env: { ANTHROPIC_AUTH_TOKEN: 'fixture-token' }, sandbox: { failIfUnavailable: false } }
  const file = writeFlagSettingsFile(settings)
  const dir = dirname(file.path)
  try {
    assert.deepEqual(JSON.parse(readFileSync(file.path, 'utf8')), settings)
    if (process.platform !== 'win32') {
      assert.equal(statSync(file.path).mode & 0o777, 0o600)
      assert.equal(statSync(dir).mode & 0o777, 0o700)
    }
  } finally {
    file.dispose()
    file.dispose()
  }
  assert.equal(existsSync(dir), false)
})
