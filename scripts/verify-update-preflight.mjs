/** Run after compile: node scripts/verify-update-preflight.mjs.
 * Real channel lifetime, questions and plan formatting. No registry or installer.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as drain } from 'node:timers/promises'
import { createChannelUi, createChannelUiLease } from '../lib/types/adapter/channel/ui.js'
import { QuestionStore } from '../lib/types/channel/questions.js'
import { t } from '../lib/types/i18n.js'
import { createUpdatePreflight } from '../lib/types/runtime/updatePreflight.js'

const current = '0.22.2'
const latest = '0.23.0'
const aligned = {
  tui: { kind: 'latest', current }, host: { kind: 'none', reason: 'newest' },
  launcher: { kind: 'none', reason: 'absent' }, currentHost: '0.3.0-rc.5', blocked: false,
}
const ready = { ...aligned, tui: { kind: 'update', current, latest } }
const migration = { ...aligned, host: { kind: 'install', from: aligned.currentHost, to: '0.4.0-rc.1', manual: ['align-engine'] } }

function fixture(ctx, options = {}) {
  const notices = [], reports = [], handoffs = []
  const lease = createChannelUiLease(() => true)
  const model = {
    working: false, closed: false, plan: ready,
    notify(text, flags) { notices.push({ text, ...flags }); return () => {} },
    pushLocal(title, lines, flags) { reports.push({ title, lines, ...flags }) },
  }
  const channel = createChannelUi(model, 'new', lease)
  const questionStore = new QuestionStore()
  const updates = createUpdatePreflight({
    profile: 'custom-profile', channel, notify: channel.notify, questionStore,
    closed: () => model.closed,
    resolvePlan: async () => model.plan,
    checkVersion: async () => undefined,
    onReady(plan) { handoffs.push(plan); model.closed = true },
    ...options,
  })
  function teardown() { updates.dispose(); lease.dispose() }
  ctx.after(teardown)
  return { ...updates, model, notices, reports, handoffs, questionStore, teardown }
}

test('recompose while /update is resolving never reads the released channel', async ctx => {
  const plan = Promise.withResolvers()
  const lookup = ctx.mock.fn(() => plan.promise)
  const ui = fixture(ctx, { resolvePlan: lookup })
  const checking = ui.onUpdate()
  const { signal } = lookup.mock.calls[0].arguments[0]
  assert.equal(signal.aborted, false)
  ui.teardown()
  assert.equal(signal.aborted, true)
  plan.resolve(ready)
  await checking
  assert.deepEqual(ui.handoffs, [])
  assert.deepEqual(ui.notices, [])
})

test('a startup settling after teardown cannot arm a new background check', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  let probes = 0
  const ui = fixture(ctx, { checkVersion: async () => { probes++ } })
  const startup = Promise.withResolvers()
  ui.checkAfterStartup(startup.promise)
  ui.teardown()
  startup.resolve()
  await drain()
  ctx.mock.timers.tick(1500)
  assert.equal(probes, 0)
})

test('teardown cancels a pending timer; a newer mount can still use the shared result', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const checkVersion = ctx.mock.fn(async () => ({ current, latest }))
  const old = fixture(ctx, { checkVersion })
  const next = fixture(ctx, { checkVersion })
  old.checkAfterStartup()
  old.teardown()
  next.checkAfterStartup(Promise.resolve())
  await drain()
  ctx.mock.timers.tick(1500)
  await drain()
  assert.equal(checkVersion.mock.callCount(), 1)
  assert.deepEqual(old.notices, [])
  assert.equal(next.notices[0].text, t('update-available', { current, latest }))
})

test('a shared check may settle after teardown without notifying the old mount', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  const version = Promise.withResolvers()
  const ui = fixture(ctx, { checkVersion: () => version.promise })
  ui.checkAfterStartup()
  ctx.mock.timers.tick(1500)
  ui.teardown()
  version.resolve({ current, latest })
  await drain()
  assert.deepEqual(ui.notices, [])
})

test('only a profile can update; one lookup and one handoff for repeated requests', async ctx => {
  assert.equal(fixture(ctx, { profile: undefined }).onUpdate, undefined)
  let lookups = 0
  const ui = fixture(ctx, { resolvePlan: async () => { lookups++; return ready } })
  await Promise.all([ui.onUpdate(), ui.onUpdate()])
  await ui.onUpdate()
  assert.equal(lookups, 1)
  assert.deepEqual(ui.handoffs, [ready])
  assert.equal(ui.handoffs[0], ready)
  assert.equal(ui.notices[0].text, t('update-plan-starting', { layers: `dsh-tui ${current} → ${latest}` }))
})

test('refusals and idle reports stay in the transcript; aligned or unsafe versions never exit', async ctx => {
  const ui = fixture(ctx)
  for (const plan of [
    { ...migration, blocked: true, tui: ready.tui, hostRange: migration.host.to },
    { ...aligned, host: { ...aligned.host, newerPublished: '0.5.0' } },
    aligned,
    { ...aligned, launcher: { kind: 'none', reason: 'unresolved' } },
    { ...ready, tui: { ...ready.tui, latest: '0.7.1', authoritative: latest } },
  ]) {
    ui.model.plan = plan
    await ui.onUpdate()
  }
  assert.equal(ui.reports.length, 2)
  assert.equal(ui.reports[0].lineLimit, 2000)
  assert.match(ui.reports[0].lines.join('\n'), /align-engine/)
  assert.match(ui.reports[1].lines.join('\n'), /0\.5\.0/)
  assert.equal(ui.notices.length, 5)
  assert.equal(ui.notices[2].text, t('update-plan-empty', { layers: `dsh-tui ${current} · dsh ${aligned.currentHost}` }))
  assert.equal(ui.notices[3].color, 'warning')
  assert.equal(ui.notices[4].text, t('update-refused-deadlock', { latest: '0.7.1', authoritative: latest }))
  assert.deepEqual(ui.handoffs, [])
})

test('mirror, unresolved TUI and launcher-only plans still reach the correct handoff', async ctx => {
  const mirror = { ...ready.tui, authoritative: '0.24.0' }
  for (const [plan, first] of [
    [{ ...ready, tui: mirror }, t('update-mirror-lag', mirror)],
    [{ ...ready, tui: { kind: 'unknown' } }, t('update-check-failed')],
    [{ ...aligned, launcher: { kind: 'copy', from: '0.22.1', version: current } }, t('update-plan-starting', { layers: `launcher 0.22.1 → ${current}` })],
  ]) {
    const ui = fixture(ctx)
    ui.model.plan = plan
    await ui.onUpdate()
    assert.equal(ui.notices[0].text, first)
    assert.equal(ui.handoffs[0], plan)
  }
})

for (const mode of ['cancel', 'working', 'exit', 'teardown', 'accept']) {
  test(`engine-only migration waits for confirmation and rechecks the mount: ${mode}`, async ctx => {
    const ui = fixture(ctx)
    ui.model.plan = migration
    const pending = ui.onUpdate()
    await drain()
    const { question } = ui.questionStore.getSnapshot()
    assert.equal(question.id, 'update-storage-migration')
    assert.deepEqual(ui.handoffs, [])
    if (mode === 'exit') ui.model.closed = true
    if (mode === 'working') ui.model.working = true
    if (mode === 'teardown') ui.teardown()
    ui.questionStore.answerCurrent({ selected: [question.options[mode === 'cancel' ? 0 : 1].label] })
    await pending
    assert.deepEqual(ui.handoffs, mode === 'accept' ? [migration] : [])
    if (mode === 'working') assert.equal(ui.notices[0].text, t('update-working'))
    else if (mode !== 'accept') assert.deepEqual(ui.notices, [])
  })
}

test('startup failure also waits 1500 ms; an unverified standalone release gets the warning', async ctx => {
  ctx.mock.timers.enable({ apis: ['setTimeout'] })
  let probes = 0
  const ui = fixture(ctx, { checkVersion: async () => { probes++; return { current, latest, isStandalone: true } } })
  const startup = Promise.withResolvers()
  ui.checkAfterStartup(startup.promise)
  ctx.mock.timers.tick(5000)
  startup.reject(new Error('fixture startup failed'))
  await drain()
  ctx.mock.timers.tick(1499)
  assert.equal(probes, 0)
  ctx.mock.timers.tick(1)
  await drain()
  assert.equal(probes, 1)
  assert.deepEqual(ui.notices, [{
    text: `${t('update-standalone-available', { current, latest })} ${t('update-standalone-no-checksum')}`,
    color: 'warning', timeoutMs: 12000,
  }])
  assert.deepEqual(ui.handoffs, [])
})
