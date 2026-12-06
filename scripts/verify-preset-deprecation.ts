/**
 * 0.21 Liangshen deprecation gate:
 *  1. exact roster ids win — `liangshen` still resolves to itself while the
 *     roster supplies it; a roster without it falls back to `standard`, and
 *     the existing `code` ↔ `ptc` bridge keeps working;
 *  2. a legacy `liangshen` preference migrates to the resolved `standard`;
 *  3. the process-wide notice queue announces one deprecated id once,
 *     switch and drain included;
 *  4. the deprecation metadata and both localized strings name the removal
 *     release, and the prefix leads the description (completion truncates
 *     from the tail);
 *  5. deadline gate: `package.json` at or past 0.22.0 must not still
 *     register `liangshen` in `bundled-presets.ts`.
 *
 * 0.22 rewrites this gate as the migration gate (keep fallbacks/retirement,
 * drop the deadline check).
 * Run: node --import tsx/esm scripts/verify-preset-deprecation.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { i18nDict, setLang, t } from '../src/i18n.js'
import { migratePresetPref, readPresetPref, writePresetPref } from '../src/presetPrefs.js'
import {
  DEPRECATED_PRESETS,
  noticePresetDeprecationNow,
  queuePresetDeprecationNotice,
  takePresetDeprecationNotices,
} from '../src/preset-deprecation.js'
import { resolveCompatiblePreset, type AgentPresetsLike } from '../src/dsh-adapter/preset-resolution.js'

let checks = 0

function pass(message: string): void {
  checks += 1
  console.log(`  ✓ ${message}`)
}

/** A roster stub: resolve only knows the ids it lists, like the real service. */
function roster(ids: readonly string[]): AgentPresetsLike {
  const list = (): { id: string; trust: 'system' }[] => ids.map(id => ({ id, trust: 'system' }))
  return {
    defaultId: 'standard',
    list: async () => list(),
    resolve: async (id?: string) => {
      const target = id ?? 'standard'
      const found = list().find(preset => preset.id === target)
      if (found === undefined) throw new Error(`unknown preset "${target}"`)
      return found
    },
    mount: async () => { throw new Error('mount is not used by this gate') },
    recompose: async () => { throw new Error('recompose is not used by this gate') },
  }
}

// 1. Exact first, fallback only when the roster lacks the requested id.
assert.equal((await resolveCompatiblePreset(roster(['standard', 'liangshen']), 'liangshen')).id, 'liangshen')
pass('roster with liangshen resolves liangshen exactly')
assert.equal((await resolveCompatiblePreset(roster(['standard']), 'liangshen')).id, 'standard')
pass('roster without liangshen falls back to standard')
assert.equal((await resolveCompatiblePreset(roster(['standard', 'ptc']), 'code')).id, 'ptc')
assert.equal((await resolveCompatiblePreset(roster(['standard', 'code']), 'ptc')).id, 'code')
pass('code ↔ ptc compatibility bridge is unchanged')
assert.equal((await resolveCompatiblePreset(roster(['standard']), 'standard')).id, 'standard')
pass('non-deprecated ids still resolve directly')

// 2. The startup migration path rewrites a stale pref to the resolved id.
const prefsDir = mkdtempSync(join(tmpdir(), 'dsh-tui-preset-deprecation-'))
try {
  assert.equal(writePresetPref('liangshen', prefsDir), true)
  assert.equal(readPresetPref(prefsDir), 'liangshen')
  assert.equal(migratePresetPref('liangshen', 'standard', prefsDir), true)
  assert.equal(readPresetPref(prefsDir), 'standard')
  pass('migratePresetPref rewrites liangshen to standard')
} finally {
  rmSync(prefsDir, { recursive: true, force: true })
}

// 3. One notice per process, whichever path claims it first.
queuePresetDeprecationNotice('liangshen', 'liangshen')
queuePresetDeprecationNotice('liangshen', 'liangshen')
assert.equal(noticePresetDeprecationNow('liangshen', 'liangshen'), 'liangshen')
assert.deepEqual(takePresetDeprecationNotices(), [])
pass('an explicit switch consumes the queued notice exactly once')
queuePresetDeprecationNotice('liangshen', 'liangshen')
assert.deepEqual(takePresetDeprecationNotices(), [])
pass('a drained notice is not queued again')
assert.equal(noticePresetDeprecationNow('liangshen', 'liangshen'), undefined)
pass('a later switch does not repeat the notice')
assert.equal(noticePresetDeprecationNow('standard', 'standard'), undefined)
pass('non-deprecated presets never notify')

// 4. Metadata and both language paths name the removal release; the prefix
//    must lead the description because the completion renderer truncates the
//    tail. (Dead keys and placeholder parity are verify:i18n's job.)
assert.equal(DEPRECATED_PRESETS.liangshen?.removeIn, '0.22.0')
assert.equal(DEPRECATED_PRESETS.liangshen?.replacement, 'standard')
const removal = DEPRECATED_PRESETS.liangshen!
for (const key of ['preset-deprecated-prefix', 'preset-deprecated-notice'] as const) {
  for (const lang of ['zh', 'en'] as const) {
    setLang(lang)
    const text = t(key, { removeIn: removal.removeIn, replacement: removal.replacement })
    assert.ok(text.includes('0.22.0'), `${key}.${lang} names 0.22.0`)
  }
}
assert.ok(String(i18nDict['preset-deprecated-prefix'].zh).startsWith('【即将弃用'), 'zh prefix leads the description')
assert.ok(String(i18nDict['preset-deprecated-prefix'].en).startsWith('[deprecated'), 'en prefix leads the description')
pass('deprecation prefix/notice name 0.22.0 in zh and en')

// 5. Deadline gate: once the package is 0.22.0, the bundled registration must
//    be gone. The release bump is the maintainer's job; this gate makes the
//    removal mechanical instead of a remembered follow-up.
const packageJson = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
const bundled = readFileSync(new URL('../src/dsh-adapter/bundled-presets.ts', import.meta.url), 'utf8')
const version = packageJson.version.split('-')[0]!
const [major = 0, minor = 0] = version.split('.').map(Number)
const atLeast022 = major > 0 || (major === 0 && minor >= 22)
assert.ok(!(atLeast022 && bundled.includes("id: 'liangshen'")), `package ${packageJson.version} must not still register liangshen`)
pass(`deadline gate holds at package ${packageJson.version}`)

console.log(`preset deprecation verified (${checks} checks)`)
