/**
 * 0.21 Liangshen deprecation gate:
 *  1. exact roster ids win — `liangshen` still resolves to itself while the
 *     roster supplies it; a roster without it falls back to `standard`, and
 *     the existing `code` ↔ `ptc` bridge keeps working;
 *  2. a legacy `liangshen` preference migrates to the resolved `standard`;
 *  3. the process-wide notice queue announces one deprecated id once across
 *     both the non-empty drain path (`takePresetDeprecationNotices`) and the
 *     explicit switch path (`noticePresetDeprecationNow`);
 *  4. `composePreset` records the hit only after `presets.mount` succeeds, so
 *     failed mounts/resumes never leak notices onto later unrelated sessions;
 *  5. `createModelActions` adds the localized deprecation prefix in
 *     `listPresets` and folds the one-time notice into the primary toast in
 *     `switchPreset` without hiding lock/pref-write warnings or falsely
 *     claiming `liangshen` is running;
 *  6. the deprecation metadata and all localized strings name the removal
 *     release, and the prefix leads the description (completion truncates
 *     from the tail);
 *  7. deadline gate: `package.json` at or past 0.22.0 must not still
 *     register `liangshen` in `bundled-presets.ts`.
 *
 * 0.22 rewrites this gate as the migration gate (keep fallbacks/retirement,
 * drop the deadline check).
 * Run: node --import tsx/esm scripts/verify-preset-deprecation.ts
 */
import fakeHome from './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { i18nDict, setLang, t } from '../src/i18n.js'
import { migratePresetPref, readPresetPref, writePresetPref } from '../src/presetPrefs.js'
import {
  DEPRECATED_PRESETS,
  noticePresetDeprecationNow,
  presetDeprecationMessage,
  queuePresetDeprecationNotice,
  resetPresetDeprecationNotices,
  takePresetDeprecationNotices,
} from '../src/preset-deprecation.js'
import { resolveCompatiblePreset, type AgentPresetInfo, type AgentPresetsLike } from '../src/dsh-adapter/preset-resolution.js'
import { composePreset } from '../src/dsh-adapter/presets.js'
import { createModelActions } from '../src/dsh-adapter/channel/model-actions.js'

let checks = 0

function pass(message: string): void {
  checks += 1
  console.log(`  ✓ ${message}`)
}

/** A roster stub: resolve only knows the ids it lists, like the real service. */
function roster(
  ids: readonly string[],
  options: { mount?: (id?: string) => Promise<AgentPresetInfo> } = {},
): AgentPresetsLike {
  const list = (): AgentPresetInfo[] => ids.map(id => ({
    id,
    trust: 'system',
    name: id === 'liangshen' ? '梁神模式' : id,
    description: id === 'liangshen' ? '梁神描述' : `${id} desc`,
  }))
  const resolve = async (id?: string): Promise<AgentPresetInfo> => {
    const target = id ?? 'standard'
    const found = list().find(preset => preset.id === target)
    if (found === undefined) throw new Error(`unknown preset "${target}"`)
    return found
  }
  return {
    defaultId: 'standard',
    list: async () => list(),
    resolve,
    mount: async (_agentCtx, id?: string) => options.mount ? options.mount(id) : resolve(id),
    recompose: async (_agentCtx, id: string) => resolve(id),
  }
}

function fakeCtx(presets: AgentPresetsLike): Context {
  return {
    get: (key: string) => (key === 'agentPresets' ? presets : undefined),
    logger: { warn() {} },
  } as unknown as Context
}

interface RecordedToast {
  readonly text: string
  readonly color?: string
  readonly timeoutMs?: number
}

function makeActions(
  presets: AgentPresetsLike,
  options: { currentPreset: string; started?: boolean },
) {
  const toasts: RecordedToast[] = []
  const appended: Array<{ type: string; data: unknown }> = []
  const agent = {
    session: {
      id: 'session-1',
      events: options.started ? [{ type: 'turn/start', seq: 1, time: 1, data: {} }] : [],
      append(type: string, data: unknown) { appended.push({ type, data }) },
    },
    ctx: {},
  } as unknown as Agent
  const state = {
    provider: 'deepseek',
    model: 'deepseek-chat',
    reasoningEffort: undefined as string | undefined,
    effortLevels: undefined as readonly string[] | undefined,
    agentPreset: options.currentPreset as string | undefined,
    working: false,
    contextWindow: undefined as number | undefined,
    emit() {},
  }
  const actions = createModelActions(fakeCtx(presets), state, {
    owner: { current: () => true },
    binding: { capture: () => ({}) as never, isCurrent: () => true },
    selection: { current: undefined },
    agent: () => agent,
    notify: (text, opts) => {
      toasts.push({ text, color: opts?.color, timeoutMs: opts?.timeoutMs ?? 4000 })
      return () => {}
    },
    checkContextWarning() {},
  })
  return { actions, state, toasts, appended }
}

const PREF_FILE = join(fakeHome, '.dsh-tui', 'agent-preset.json')

try {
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

  // 3. One notice per process — test BOTH non-empty drain AND explicit switch.
  resetPresetDeprecationNotices()
  queuePresetDeprecationNotice('liangshen', 'liangshen')
  queuePresetDeprecationNotice('liangshen', 'liangshen')
  assert.deepEqual(takePresetDeprecationNotices(), [{ id: 'liangshen', resolved: 'liangshen' }])
  assert.deepEqual(takePresetDeprecationNotices(), [])
  queuePresetDeprecationNotice('liangshen', 'liangshen')
  assert.deepEqual(takePresetDeprecationNotices(), [])
  assert.equal(noticePresetDeprecationNow('liangshen', 'liangshen'), undefined)
  pass('drain returns the queued hit once and suppresses later re-queues and switches')

  resetPresetDeprecationNotices()
  queuePresetDeprecationNotice('liangshen', 'liangshen')
  queuePresetDeprecationNotice('liangshen', 'liangshen')
  assert.deepEqual(noticePresetDeprecationNow('liangshen', 'liangshen'), { id: 'liangshen', resolved: 'liangshen' })
  assert.deepEqual(takePresetDeprecationNotices(), [])
  assert.equal(noticePresetDeprecationNow('liangshen', 'liangshen'), undefined)
  assert.equal(noticePresetDeprecationNow('standard', 'standard'), undefined)
  pass('explicit switch consumes a queued hit once and non-deprecated ids stay silent')

  // 4. composePreset queues only after presets.mount succeeds (no failed-mount leak).
  resetPresetDeprecationNotices()
  const brokenRoster = roster(['standard', 'liangshen'], {
    mount: async () => { throw new Error('missing tool-subagent-list-agents') },
  })
  const failedComp = await composePreset(fakeCtx(brokenRoster), 'liangshen')
  assert.deepEqual(takePresetDeprecationNotices(), [])
  await assert.rejects(() => failedComp.setup!(fakeCtx(brokenRoster)), /missing tool-subagent-list-agents/)
  assert.deepEqual(takePresetDeprecationNotices(), [])
  pass('failed presets.mount never leaks a deprecation notice')

  resetPresetDeprecationNotices()
  const healthyComp = await composePreset(fakeCtx(roster(['standard', 'liangshen'])), 'liangshen')
  assert.deepEqual(takePresetDeprecationNotices(), [])
  await healthyComp.setup!(fakeCtx(roster(['standard', 'liangshen'])))
  assert.deepEqual(takePresetDeprecationNotices(), [{ id: 'liangshen', resolved: 'liangshen' }])
  pass('successful composePreset mount queues the exact hit')

  resetPresetDeprecationNotices()
  const fallbackComp = await composePreset(fakeCtx(roster(['standard'])), 'liangshen')
  assert.equal(fallbackComp.agentPreset, 'standard')
  await fallbackComp.setup!(fakeCtx(roster(['standard'])))
  const fallbackHits = takePresetDeprecationNotices()
  assert.deepEqual(fallbackHits, [{ id: 'liangshen', resolved: 'standard' }])
  for (const lang of ['zh', 'en'] as const) {
    setLang(lang)
    const msg = presetDeprecationMessage(fallbackHits[0]!.id, fallbackHits[0]!.resolved)!
    assert.ok(msg.includes('0.22.0') && msg.includes('standard'), `fallback message (${lang}) names 0.22.0 and standard`)
    assert.ok(!msg.includes('本次仍按 liangshen') && !msg.includes('This run still uses liangshen'), `fallback message (${lang}) does not claim liangshen ran`)
  }
  pass('fallback composePreset mount records concrete standard resolution and accurate copy')

  // 5. model-actions: listPresets prefix & switchPreset single-toast behavior.
  const listHarness = makeActions(roster(['standard', 'liangshen']), { currentPreset: 'standard' })
  for (const lang of ['zh', 'en'] as const) {
    setLang(lang)
    const options = await listHarness.actions.listPresets()
    const ls = options.find(option => option.id === 'liangshen')!
    const std = options.find(option => option.id === 'standard')!
    const expectedStart = lang === 'zh' ? '【即将弃用' : '[deprecated'
    assert.ok(ls.description?.startsWith(expectedStart) && ls.description.includes('0.22.0'), `listPresets (${lang}) leads with deprecation prefix`)
    assert.ok(!std.description?.startsWith(expectedStart), `listPresets (${lang}) leaves standard untouched`)
  }
  pass('listPresets prepends the localized deprecation prefix only to deprecated presets')

  // 5a. Locked started session: single toast preserves lock notice + deprecation without false running claim.
  resetPresetDeprecationNotices()
  setLang('en')
  const locked = makeActions(roster(['standard', 'liangshen']), { currentPreset: 'standard', started: true })
  assert.equal(await locked.actions.switchPreset('liangshen'), true)
  assert.equal(locked.state.agentPreset, 'standard')
  assert.equal(locked.toasts.length, 1, 'locked switch emits one combined toast (never buries lock warning)')
  assert.ok(locked.toasts[0]!.text.includes('preset locked (current: standard)'), 'lock warning stays visible')
  assert.ok(locked.toasts[0]!.text.includes('0.22.0'), 'deprecation notice is folded into the toast')
  assert.ok(!locked.toasts[0]!.text.includes('This run still uses liangshen'), 'locked switch does not claim liangshen is running')
  assert.equal(locked.toasts[0]!.timeoutMs, 10000)
  // Second switch in the same process does not repeat deprecation.
  assert.equal(await locked.actions.switchPreset('liangshen'), true)
  assert.equal(locked.toasts.length, 2)
  assert.ok(!locked.toasts[1]!.text.includes('0.22.0'), 'later locked switch does not repeat deprecation')
  pass('locked switch keeps lock warning visible and folds one-time deprecation without false running claim')

  // 5a-fallback. Locked started session on `minimal` when roster lacks `liangshen`:
  // only saves `standard` as the future default, so must not claim "this run fell back to standard".
  resetPresetDeprecationNotices()
  setLang('en')
  const lockedFallback = makeActions(roster(['standard', 'minimal']), { currentPreset: 'minimal', started: true })
  assert.equal(await lockedFallback.actions.switchPreset('liangshen'), true)
  assert.equal(lockedFallback.state.agentPreset, 'minimal')
  assert.equal(lockedFallback.toasts.length, 1)
  assert.ok(lockedFallback.toasts[0]!.text.includes('preset locked (current: minimal)') && lockedFallback.toasts[0]!.text.includes('Saved as default: standard'))
  assert.ok(lockedFallback.toasts[0]!.text.includes('0.22.0'))
  assert.ok(!lockedFallback.toasts[0]!.text.includes('this run fell back to standard'), 'locked fallback does not claim the live run fell back')
  pass('locked switch with roster fallback uses generic deprecation notice instead of claiming current run fell back')

  // 5b. Pref-write failure: single toast preserves write-failure warning + deprecation.
  rmSync(PREF_FILE, { recursive: true, force: true })
  mkdirSync(PREF_FILE, { recursive: true }) // directory at file path -> EISDIR on writeFileSync across OSes
  try {
    resetPresetDeprecationNotices()
    setLang('zh')
    const writeFailBlank = makeActions(roster(['standard', 'liangshen']), { currentPreset: 'standard', started: false })
    assert.equal(await writeFailBlank.actions.switchPreset('liangshen'), true)
    assert.equal(writeFailBlank.toasts.length, 1, 'pref-write failure on blank switch emits one combined toast')
    assert.ok(writeFailBlank.toasts[0]!.text.includes('默认偏好写入失败'), 'write-failure warning stays visible')
    assert.ok(writeFailBlank.toasts[0]!.text.includes('0.22.0'), 'deprecation advice stays included')

    resetPresetDeprecationNotices()
    const writeFailMigrate = makeActions(roster(['standard']), { currentPreset: 'standard', started: false })
    assert.equal(await writeFailMigrate.actions.switchPreset('liangshen'), true)
    assert.equal(writeFailMigrate.toasts.length, 1, 'pref-write failure on migrate emits one combined toast')
    assert.ok(writeFailMigrate.toasts[0]!.text.includes('默认偏好写入失败'), 'migrate write-failure warning stays visible')
    assert.ok(writeFailMigrate.toasts[0]!.text.includes('回退为 standard'), 'fallback notice reports standard')
  } finally {
    rmSync(PREF_FILE, { recursive: true, force: true })
  }
  pass('pref-write failure warnings remain visible alongside one-time deprecation')

  // 5c. Fallback switch on a blank session without liangshen in roster.
  resetPresetDeprecationNotices()
  setLang('en')
  const fallbackSwitch = makeActions(roster(['standard', 'minimal']), { currentPreset: 'minimal', started: false })
  assert.equal(await fallbackSwitch.actions.switchPreset('liangshen'), true)
  assert.equal(fallbackSwitch.state.agentPreset, 'standard')
  assert.equal(fallbackSwitch.toasts.length, 1)
  assert.ok(fallbackSwitch.toasts[0]!.text.includes('Preset switched: standard'), 'reports concrete switched preset')
  assert.ok(fallbackSwitch.toasts[0]!.text.includes('fell back to standard') && fallbackSwitch.toasts[0]!.text.includes('0.22.0'))
  assert.ok(!fallbackSwitch.toasts[0]!.text.includes('This run still uses liangshen'))
  pass('fallback switch reports standard accurately in one toast')

  // 6. Metadata and all localized strings name 0.22.0; prefix leads description.
  assert.equal(DEPRECATED_PRESETS.liangshen?.removeIn, '0.22.0')
  assert.equal(DEPRECATED_PRESETS.liangshen?.replacement, 'standard')
  const removal = DEPRECATED_PRESETS.liangshen!
  for (const key of ['preset-deprecated-prefix', 'preset-deprecated-notice', 'preset-deprecated-fallback-notice'] as const) {
    for (const lang of ['zh', 'en'] as const) {
      setLang(lang)
      const text = t(key, { removeIn: removal.removeIn, replacement: removal.replacement, resolved: removal.replacement })
      assert.ok(text.includes('0.22.0'), `${key}.${lang} names 0.22.0`)
      assert.ok(!text.includes('本次仍按 liangshen') && !text.includes('This run still uses liangshen'), `${key}.${lang} has no unconditional liangshen-running claim`)
    }
  }
  assert.ok(String(i18nDict['preset-deprecated-prefix'].zh).startsWith('【即将弃用'), 'zh prefix leads the description')
  assert.ok(String(i18nDict['preset-deprecated-prefix'].en).startsWith('[deprecated'), 'en prefix leads the description')
  pass('deprecation prefix and notices name 0.22.0 in zh and en')

  // 7. Deadline gate: once the package is 0.22.0, the bundled registration must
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
} finally {
  rmSync(fakeHome, { recursive: true, force: true })
}
