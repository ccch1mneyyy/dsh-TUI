/**
 * /resume preflight must give back every uncommitted mount reservation.
 * Real resume action, binding transaction and disk ledger; only the Agent
 * factory and external veto/compaction callbacks are controlled test doubles.
 * No model, credentials, network, or user profile is used.
 * Run: node --import tsx/esm scripts/verify-resume-reservation.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-resume-reservation-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = join(home, 'dsh')
process.env.DSH_TUI_LANG = 'en'

const [
  { Context },
  { createSessionResumeActions },
  { createChannelBinding, dshChannelBinding },
  { createChannelOwner },
  { createDshSession },
  { clearOwnMounts, occupancyOf, ownMounts, publishMounts, readSessionOwners },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('../src/dsh-adapter/channel/session-resume.js'),
  import('../src/dsh-adapter/channel/binding.js'),
  import('../src/dsh-adapter/channel/owner.js'),
  import('../src/dsh-adapter/backend/session.js'),
  import('../src/sessionMounts.js'),
])

type Deps = Parameters<typeof createSessionResumeActions>[3]
type Hooks = {
  veto?: Deps['sessionSwitchVetoed']
  compact?: Deps['settleCompaction']
  lookup?: () => ReturnType<Deps['binding']['capture']>['agent'] | undefined
  current?: Deps['binding']['isCurrent']
  open?: () => Promise<void>
  recordedPreset?: string
}
const targetId = 'resume-target'
const fail = () => { throw new Error('injected preflight failure') }

function fixture(hooks: Hooks = {}) {
  const ctx = new Context()
  const owner = createChannelOwner()
  const makeAgent = (id: string) => ({
    id, status: 'idle', options: {},
    session: { id, seq: 0, events: [], header: { cwd: home, createdAt: 0 } },
    followup() {}, steer() {}, cancel() {}, inbox: { remove: () => true },
    ctx: { on: () => () => undefined },
  })
  const source = makeAgent('resume-source')
  const target = makeAgent(targetId)
  let opens = 0
  let adoptedLive = 0
  const sourceHandle = { agent: source, async dispose() {} }
  const binding = dshChannelBinding(createChannelBinding(createDshSession(ctx, { agent: source as never, handle: sourceHandle as never }), owner))
  if (hooks.current !== undefined) binding.isCurrent = hooks.current
  const provide = (ctx as unknown as { provide(name: string, value: unknown): void }).provide.bind(ctx)
  if (hooks.recordedPreset) {
    provide('sessionPersistence', {
      load: async () => ({ meta: { agentPreset: hooks.recordedPreset }, events: [] }),
    })
  }
  provide('agents', {
    get: () => hooks.lookup?.(),
    resume: async () => {
      opens += 1
      await hooks.open?.()
      return { agent: target, dispose: async () => undefined }
    },
  })
  const state = {
    rows: [], pending: [], agentId: source.id, sessionId: source.id, cwd: home,
    displayCwd: home, provider: 'test', model: 'test', status: 'idle', emit() {},
  } as Parameters<typeof createSessionResumeActions>[1]
  const backgroundHandles: Deps['backgroundHandles'] = new Map()
  const actions = createSessionResumeActions(ctx, state, { provider: 'test', model: 'test' }, {
    owner,
    binding,
    adoptLive: async () => { adoptedLive += 1; return { ok: true } },
    backgroundHandles, rowIds: { value: 0 },
    resetProjector() {}, resetSubagents() {}, parkSubagents() {}, resetJobs() {},
    replay() {}, settleReplay() {}, describeWorkspace: () => ({}),
    refreshGitBranch() {}, bindAgent() {}, refreshCommands() {},
    refreshLoadedContext: async () => {}, refreshSkillCommands: async () => {},
    clearStagedImages() {}, resetIdeSelection() {},
    settleCompaction: hooks.compact ?? (async () => {}),
    sessionSwitchVetoed: hooks.veto ?? (async () => false),
    notify() {}, notifySessionSwitched() {},
    runtime: { mode: 'legacy', slices: [] },
  })
  return {
    actions, binding, owner, target, source, ctx, backgroundHandles,
    get opens() { return opens }, get adoptedLive() { return adoptedLive },
    async close() { owner.dispose(); await ctx.fiber.dispose(); clearOwnMounts() },
  }
}

function assertFree(label: string): void {
  assert.equal(ownMounts().includes(targetId), false, `${label}: no local claim remains`)
  assert.equal(occupancyOf(targetId, readSessionOwners()).kind, 'free', `${label}: the ledger immediately frees the target`)
  assert.equal(publishMounts([]), true)
  assert.equal(readSessionOwners().has(targetId), false, `${label}: the next publisher beat cannot resurrect the pin`)
}

const failures: unknown[] = []
async function test(name: string, run: () => Promise<void>) {
  try { await run(); console.log(`PASS ${name}`) }
  catch (error) { failures.push(error); console.error(`FAIL ${name}`, error) }
  finally { clearOwnMounts() }
}

try {
  // A slow disk resume retains the foreground binding across awaits. Another
  // navigation must not start a second writer against that same capture.
  for (const nextId of [targetId, 'another-resume-target']) {
    await test(`overlapping resume ${nextId} is refused before opening another writer`, async () => {
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const f = fixture({ open: async () => { entered.resolve(); await gate.promise } })
      const first = f.actions.resumeTo(targetId)
      let second: Promise<Awaited<typeof first>> | undefined
      let deadline: ReturnType<typeof setTimeout> | undefined
      try {
        await entered.promise
        second = f.actions.resumeTo(nextId)
        const result = await Promise.race([
          second,
          new Promise<'still pending'>(resolve => { deadline = setTimeout(() => resolve('still pending'), 1000) }),
        ])
        assert.deepEqual(result, { ok: false, reason: 'cancelled' }, `overlap is refused without waiting for the first factory; opens=${f.opens}`)
        assert.equal(f.opens, 1, 'the overlapping request never opens another handle')
        assert.equal(f.owner.current(), true)
        assert.equal(f.binding.agent, f.source, 'the source remains attached while history loads')
        gate.resolve()
        assert.equal((await first).ok, true)
        assert.equal(f.binding.agent, f.target)
        assert.equal(f.owner.current(), true, 'the accepted navigation keeps a usable Channel')
        assert.deepEqual(await f.actions.resumeTo(targetId), { ok: true }, 'admission reopens after success')
      } finally {
        if (deadline !== undefined) clearTimeout(deadline)
        gate.resolve()
        await Promise.allSettled(second === undefined ? [first] : [first, second])
        await f.close()
      }
    })
  }

  await test('missing Chat refuses a row rewind before interrupting the current turn', async () => {
    const { createRewindToAction } = await import('../src/dsh-adapter/channel/session-rewind.js')
    const f = fixture()
    try {
      Object.assign(f.source.session.header, { agentPreset: 'chat' })
      let cancelled = false
      f.binding.session.cancel = () => { cancelled = true; throw new Error('unexpected cancellation') }
      const notices: string[] = []
      const rewind = createRewindToAction(f.ctx, { working: true, cwd: home, model: 'test', provider: 'test' }, {
        owner: f.owner, binding: f.binding, settleCompaction: async () => {},
        notify: text => { notices.push(text) }, adoptForkedAgent: fail, notifySessionSwitched: fail,
      })
      assert.equal(await rewind({ id: 1, seq: 1, kind: 'user', text: 'retry' }), null)
      assert.equal(cancelled, false)
      assert.match(notices.join(' '), /Chat/)
      assert.equal(f.binding.agent, f.source)
    } finally { await f.close() }
  })

  await test('missing Chat never opens the session with host tools or leaves a reservation', async () => {
    const f = fixture({ recordedPreset: 'chat' })
    try {
      const result = await f.actions.resumeTo(targetId)
      assert.equal(result.ok, false)
      assert.equal(f.opens, 0)
      assert.equal(f.binding.agent, f.source)
      assertFree('unavailable Chat')
    } finally { await f.close() }
  })

  for (const stage of ['veto throw', 'factory failure'] as const) {
    await test(`resume admission releases after ${stage}`, async () => {
      let failOnce = true
      const rejectOnce = async () => { if (failOnce) { failOnce = false; fail() } }
      const f = fixture(stage === 'veto throw'
        ? { veto: async () => { await rejectOnce(); return false } }
        : { open: rejectOnce })
      try {
        if (stage === 'veto throw') await assert.rejects(f.actions.resumeTo(targetId), /injected preflight failure/)
        else assert.equal((await f.actions.resumeTo(targetId)).ok, false)
        assert.equal(f.owner.current(), true, 'failed preparation leaves the current Channel alive')
        assertFree(stage)
        assert.equal((await f.actions.resumeTo(targetId)).ok, true, 'retry can acquire admission')
        assert.equal(f.binding.agent, f.target)
        assert.equal(f.owner.current(), true)
      } finally { await f.close() }
    })
  }

  for (const stage of ['veto', 'compaction', 'binding recheck', 'registry recheck'] as const) {
    await test(`${stage} throw abandons the reservation`, async () => {
      let checks = 0
      const hooks: Hooks = stage === 'veto' ? { veto: async () => fail() }
        : stage === 'compaction' ? { compact: async () => fail() }
        : stage === 'binding recheck' ? { current: () => ++checks === 1 ? true : fail() }
        : { lookup: () => ++checks === 1 ? undefined : fail() }
      const f = fixture(hooks)
      try {
        await assert.rejects(f.actions.resumeTo(targetId), /injected preflight failure/)
        assert.equal(f.opens, 0, 'preflight failure never opens a writer')
        assertFree(stage)
        assert.equal(f.binding.agent.id, 'resume-source', 'the foreground is unchanged')
      } finally { await f.close() }
    })
  }

  for (const stage of ['veto', 'compaction'] as const) {
    await test(`${stage} await holds through publisher beats, then releases on failure`, async () => {
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const wait = async () => { entered.resolve(); await gate.promise; return false }
      const f = fixture(stage === 'veto' ? { veto: wait } : { compact: async () => { await wait() } })
      try {
        const pending = f.actions.resumeTo(targetId)
        await entered.promise
        assert.equal(publishMounts([]), true)
        assert.equal(occupancyOf(targetId, readSessionOwners()).kind, 'mine', 'in-flight claim survives an empty registry beat')
        gate.reject(new Error('injected preflight failure'))
        await assert.rejects(pending, /injected preflight failure/)
        assertFree(stage)
      } finally { await f.close() }
    })
  }

  await test('ordinary veto abandons only a newly acquired claim', async () => {
    const f = fixture({ veto: async () => true })
    try {
      assert.deepEqual(await f.actions.resumeTo(targetId), { ok: false, reason: 'cancelled' })
      assertFree('veto')
      assert.equal(publishMounts([targetId]), true)
      assert.deepEqual(await f.actions.resumeTo(targetId), { ok: false, reason: 'cancelled' })
      assert.equal(occupancyOf(targetId, readSessionOwners()).kind, 'mine', 'a claim owned before this attempt is retained')
    } finally { await f.close() }
  })

  await test('foreground revocation after compaction abandons the claim', async () => {
    const f = fixture({ compact: async () => { f.owner.dispose() } })
    try {
      assert.deepEqual(await f.actions.resumeTo(targetId), { ok: false, reason: 'cancelled' })
      assertFree('revoked foreground')
      assert.equal(f.opens, 0)
    } finally { await f.close() }
  })

  await test('target appearing during preflight cancels without opening a second writer', async () => {
    let replaced = false
    const f = fixture({ compact: async () => { replaced = true }, lookup: () => replaced ? f.target as never : undefined })
    try {
      assert.deepEqual(await f.actions.resumeTo(targetId), { ok: false, reason: 'cancelled' })
      assert.equal(f.opens, 0)
      assert.equal(f.adoptedLive, 0)
      assertFree('registry replacement')
    } finally { await f.close() }
  })

  await test('resuming the attached session is a no-op until it ends, then reopens it', async () => {
    const f = fixture()
    try {
      assert.deepEqual(await f.actions.resumeTo('resume-source'), { ok: true })
      assert.equal(f.opens, 0, 'a live foreground is never reopened')
      // The agent went away under the screen (#1651): the session is disposed.
      f.binding.session.subscribe(() => undefined)
      f.ctx.emit('agent/disposed' as never, { agent: f.source } as never)
      assert.equal(f.binding.session.status, 'disposed')
      // It ran a turn before it ended, so the old handle would look worth
      // parking — the very case the same-id reopen must refuse.
      ;(f.source.session.events as unknown[]).push({ type: 'user/message' })
      assert.equal((await f.actions.resumeTo('resume-source')).ok, true)
      assert.equal(f.opens, 1, 'a disposed foreground reopens through the disk path')
      assert.equal(f.binding.agent.session.id, targetId, 'the reopened session is adopted')
      // Reopening its own id is not a switch: the disposed handle it replaced
      // must not be parked in the background ledger under the id it now owns.
      assert.equal(f.backgroundHandles.size, 0, 'the replaced disposed handle is not parked')
    } finally { await f.close() }
  })

  for (const errorName of ['SessionAlreadyOwnedError', 'SessionFormatError', 'Error']) {
    await test(`writer error ${errorName} preserves classification and releases the reservation`, async () => {
      let locked = true
      const failure = new Error('SessionAlreadyOwnedError in an unrelated message')
      failure.name = errorName
      const f = fixture({ open: async () => { if (locked) throw failure } })
      try {
        const result = await f.actions.resumeTo(targetId)
        assert.equal(result.ok, false)
        if (result.ok || result.reason !== 'failed') throw new Error('Expected the compatible failed result')
        if (errorName === 'SessionAlreadyOwnedError') {
          assert.equal(result.code, 'owned-elsewhere')
          assert.match(result.error, /Release it.*retry resume/)
          assert.doesNotMatch(result.error, /PID|unrelated message/)
        } else {
          assert.equal(result.code, undefined)
          assert.equal(result.error, failure.message, 'format and unrelated errors retain their own diagnostics')
        }
        assertFree(errorName)
        assert.equal(f.binding.agent.id, 'resume-source', 'a writer refusal cannot change the foreground')
        locked = false
        assert.equal((await f.actions.resumeTo(targetId)).ok, true, 'retry succeeds after the real holder releases')
        assert.equal(f.binding.agent.session.id, targetId)
      } finally { await f.close() }
    })
  }

  for (const successful of [false, true]) {
    await test(`disk handoff retains its claim until ${successful ? 'commit' : 'open failure'}`, async () => {
      const entered = Promise.withResolvers<void>()
      const gate = Promise.withResolvers<void>()
      const f = fixture({ open: async () => { entered.resolve(); await gate.promise } })
      try {
        const pending = f.actions.resumeTo(targetId)
        await entered.promise
        assert.equal(publishMounts([]), true)
        assert.equal(occupancyOf(targetId, readSessionOwners()).kind, 'mine', 'outer finally must not release a transferred claim')
        if (successful) gate.resolve()
        else gate.reject(new Error('open failed'))
        const result = await pending
        assert.equal(result.ok, successful)
        if (successful) {
          assert.equal(f.binding.agent.session.id, targetId)
          assert.equal(publishMounts([targetId]), true)
          assert.equal(occupancyOf(targetId, readSessionOwners()).kind, 'mine', 'the committed registry owns the mount')
        }
        assert.equal(publishMounts([]), true)
        assertFree('finished disk handoff')
      } finally { await f.close() }
    })
  }
} finally {
  clearOwnMounts()
  rmSync(home, { recursive: true, force: true })
}
assert.equal(failures.length, 0, `${failures.length} reservation checks failed`)
