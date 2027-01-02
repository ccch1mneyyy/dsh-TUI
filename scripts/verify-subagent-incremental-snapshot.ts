/**
 * Regression (+ optional --bench) for incremental subagent snapshots,
 * per-field immutable structural sharing, and O(1) read-view reuse (issue #2362).
 *
 * Run: node --import tsx/esm scripts/verify-subagent-incremental-snapshot.ts [--bench]
 */
import './lib/fake-home.mjs' // must stay first: DATA_DIR resolves at import time
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { Context } from '@deepseek-ai/cordis'
import { createChannelReadView, freezeChannelReadData, markChannelReadDirty } from '../src/adapter/channel/read-view.js'
import { registerTuiChannel } from '../src/adapter/channel/host-registry.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { mountChannelUi } from '../src/dsh-adapter/channel-ui.js'
import { createSubagentProjection } from '../src/dsh-adapter/channel/subagent-projection.js'
import { SubagentActivityStore } from '../src/dsh-adapter/subagents.js'
import type { ChatRow, SubagentState } from '../src/dsh-adapter/channel/types.js'
import { settled } from './lib/term-test.mjs'

const RUN_BENCH = process.argv.includes('--bench')

// ============================================================================
// 1. freezeChannelReadData: fail-closed validation and O(1) read-view sharing
// ============================================================================
{
  const inner = freezeChannelReadData([{ id: 't1', name: 'bash' }])
  const outer = freezeChannelReadData({ list: inner, meta: { ok: true } })
  assert.ok(Object.isFrozen(inner) && Object.isFrozen(inner[0]))
  assert.ok(Object.isFrozen(outer) && Object.isFrozen(outer.meta))

  const read = createChannelReadView(() => {})
  const v1 = read({ outer }, 1)
  const v2 = read({ outer }, 2)
  assert.equal(v1.outer, outer, 'branded plain data is reused in O(1) by read-view')
  assert.equal(v2.outer, outer, 'branded plain data stays identical across channel versions')
  assert.equal(freezeChannelReadData(outer), outer, 'validated frozen data stays reusable')

  // Ordinary read projections brand containers as non-executable even when
  // they hold mutable non-plain leaves; that marker must not skip freeze validation.
  const projectedMutable = read({ date: new Date(0), map: new Map([['k', 1]]) }, 3)
  assert.throws(() => freezeChannelReadData(projectedMutable), TypeError, 'read-projected mutable leaves must still be rejected')
  const projectedCallable = read({ run: () => 'live' }, 4)
  assert.throws(() => freezeChannelReadData(projectedCallable), TypeError, 'read-projected callable graph must still be rejected')

  // Reject unsafe shapes and leave rejected graphs unbranded so read-view still fences them.
  let invoked = 0
  const withCallback = { safe: { a: 1 }, action: () => { invoked += 1 } }
  assert.throws(() => freezeChannelReadData(withCallback), TypeError, 'functions must be rejected')
  let active = true
  const fencedRead = createChannelReadView(() => { if (!active) throw new Error('lifetime ended') })
  const projectedWithCallback = fencedRead(withCallback, 1)
  assert.notEqual(projectedWithCallback, withCallback, 'rejected parent must not be branded')
  projectedWithCallback.action()
  assert.equal(invoked, 1)
  active = false
  assert.throws(() => projectedWithCallback.action(), /lifetime ended/, 'rejected graph must still be fenced')

  assert.throws(() => freezeChannelReadData(Object.freeze({ fn: () => {} })), TypeError, 'pre-frozen object with function must still be rejected')
  const withGetter = Object.defineProperty({}, 'secret', { enumerable: true, get: () => () => {} })
  assert.throws(() => freezeChannelReadData(withGetter), TypeError, 'accessor properties must be rejected')
  const withSymbol = { [Symbol('s')]: 1 }
  assert.throws(() => freezeChannelReadData(withSymbol), TypeError, 'symbol properties must be rejected')
  const cyclic: Record<string, unknown> = {}
  cyclic.self = cyclic
  assert.throws(() => freezeChannelReadData(cyclic), TypeError, 'cycles must be rejected')
  assert.throws(() => freezeChannelReadData({ id: 1, kind: 'subagent', text: 'x' }), TypeError, 'transcript rows must be rejected')
  assert.throws(() => freezeChannelReadData(new Date()), TypeError, 'Date must be rejected')
  assert.throws(() => freezeChannelReadData(/abc/u), TypeError, 'RegExp must be rejected')
  assert.throws(() => freezeChannelReadData(new Map()), TypeError, 'Map must be rejected')
  assert.throws(() => freezeChannelReadData(new Set()), TypeError, 'Set must be rejected')
  assert.throws(() => freezeChannelReadData(new Uint8Array([1, 2])), TypeError, 'Uint8Array must be rejected')
  class CustomBox { value = 1 }
  assert.throws(() => freezeChannelReadData(new CustomBox()), TypeError, 'class instances must be rejected')
  class CustomArray extends Array<number> {}
  assert.throws(() => freezeChannelReadData(new CustomArray(1, 2)), TypeError, 'Array subclasses must be rejected')
  const expando = [1] as unknown[] & { extra?: unknown }
  expando.extra = () => {}
  assert.throws(() => freezeChannelReadData(expando), TypeError, 'array expando properties must be rejected')
  const sparseExpando = new Array<unknown>(2) as unknown[] & { extra?: unknown }
  sparseExpando[1] = 'ok'
  sparseExpando.extra = () => {}
  assert.throws(() => freezeChannelReadData(sparseExpando), TypeError, 'sparse array expando properties must be rejected')
  assert.throws(() => freezeChannelReadData(null as unknown as object), TypeError, 'null must be rejected')
}

// ============================================================================
// 2. SubagentActivityStore: per-agent + per-field caching and ALL invalidation paths
// ============================================================================
{
  const store = new SubagentActivityStore()
  store.onSpawned('a1', 'subagent', 'deepseek', { runId: 'r1', description: 'worker-1', startedAt: 1000 })
  store.onSpawned('a2', 'subagent', 'deepseek', { runId: 'r2', description: 'worker-2', startedAt: 1000 })
  store.recordTool('a1', { id: 't1', name: 'bash', status: 'completed', startedAt: 1100 })
  store.recordTool('a2', { id: 't2', name: 'read', status: 'running', startedAt: 1100 })
  store.setTokens('a2', { inputTokens: 10, outputTokens: 5 })
  store.setCumulativeTokens('a2', { input: 10, output: 5, cacheRead: 0, cacheWrite: 0, total: 15 })
  store.onCompleted('a1', 'done', 'completed', 2000)

  const snap1 = store.snapshot()
  assert.ok(Object.isFrozen(snap1), 'snapshot array must be frozen')
  assert.equal(store.snapshot(), snap1, 'unchanged snapshot() must return cached array in O(1)')
  const snap1A1 = snap1.find(s => s.agentId === 'a1')!
  const snap1A2 = snap1.find(s => s.agentId === 'a2')!
  assert.ok(Object.isFrozen(snap1A1) && Object.isFrozen(snap1A1.toolCalls) && Object.isFrozen(snap1A1.outputEvents))

  // get() must read per-agent cache in O(1) without calling snapshot().
  let snapshotCalls = 0
  const origSnapshot = store.snapshot.bind(store)
  store.snapshot = () => { snapshotCalls += 1; return origSnapshot() }
  assert.equal(store.get('a1'), snap1A1, 'get() must return cached frozen snapshot in O(1)')
  assert.equal(snapshotCalls, 0, 'get() must not invoke snapshot()')
  store.snapshot = origSnapshot

  // Output-only mutation on a2: a1 stays identical; a2.toolCalls/tokens/cumulativeTokens/settledRuns stay identical (Q1).
  store.appendOutput('a2', 'hello', 'text')
  const snap2 = store.snapshot()
  assert.notEqual(snap2, snap1, 'mutating any agent invalidates roster snapshot array')
  const snap2A1 = snap2.find(s => s.agentId === 'a1')!
  const snap2A2 = snap2.find(s => s.agentId === 'a2')!
  assert.equal(snap2A1, snap1A1, 'untouched subagent retains exact snapshot reference')
  assert.notEqual(snap2A2, snap1A2, 'mutated subagent gets a fresh snapshot')
  assert.deepEqual(snap2A2.output, ['hello'])
  assert.equal(snap2A2.toolCalls, snap1A2.toolCalls, 'appendOutput must reuse cached toolCalls array (Q1)')
  assert.equal(snap2A2.tokens, snap1A2.tokens, 'appendOutput must reuse cached tokens object')
  assert.equal(snap2A2.cumulativeTokens, snap1A2.cumulativeTokens, 'appendOutput must reuse cached cumulativeTokens object')
  assert.equal(snap2A2.settledRuns, snap1A2.settledRuns, 'appendOutput must reuse cached settledRuns array')

  // appendOutput second branch (append to existing unsettled line + newline split)
  store.appendOutput('a2', ' world\nnext', 'text')
  const snap3A2 = store.get('a2')!
  assert.deepEqual(snap3A2.output, ['hello world', 'next'])
  assert.equal(snap3A2.outputEvents[0]?.settled, true)
  assert.equal(snap3A2.outputEvents[1]?.settled, false)
  assert.equal(snap3A2.toolCalls, snap1A2.toolCalls, 'newline split appendOutput still reuses cached toolCalls')

  // flushOutput invalidates outputEvents.settled
  store.flushOutput('a2')
  const snapFlushA2 = store.get('a2')!
  assert.equal(snapFlushA2.outputEvents[1]?.settled, true, 'flushOutput must invalidate cache')
  assert.equal(snapFlushA2.toolCalls, snap1A2.toolCalls, 'flushOutput keeps toolCalls cached')

  // recordTool + tool/result invalidate toolCalls while keeping output/tokens cached
  const beforeToolOut = snapFlushA2.output
  const beforeToolEvents = snapFlushA2.outputEvents
  store.recordTool('a2', { id: 't3', name: 'grep', status: 'running', startedAt: 1300 })
  const snapRecTool = store.get('a2')!
  assert.equal(snapRecTool.toolCalls.length, 2, 'recordTool must invalidate toolCalls cache')
  assert.equal(snapRecTool.output, beforeToolOut, 'recordTool keeps output cached')
  assert.equal(snapRecTool.outputEvents, beforeToolEvents, 'recordTool keeps outputEvents cached')

  store.onSessionEvent('a2', {
    type: 'tool/result',
    data: { message: { source: { callId: 't3' }, content: [{ type: 'text', text: 'matched 3 lines' }] } },
  })
  const snapToolRes = store.get('a2')!
  assert.equal(snapToolRes.toolCalls.find(t => t.id === 't3')?.status, 'completed', 'tool/result must invalidate toolCalls cache')
  assert.equal(snapToolRes.toolCalls.find(t => t.id === 't3')?.resultPreview, 'matched 3 lines')

  // Malformed tool/call with non-string arguments must not break freezeChannelReadData or leak objects/functions.
  store.onSessionEvent('a2', {
    type: 'tool/call',
    data: { callId: 't-malformed', name: 'bash', arguments: { bad: () => {} } },
  })
  const snapMalformed = store.get('a2')!
  assert.equal(snapMalformed.toolCalls.find(t => t.id === 't-malformed')?.argsPreview, undefined, 'non-string tool/call arguments must be dropped')

  // onStreamFrame start -> chunk -> abandoned end (restoreAttempt + clearStreamUsage)
  const beforeStreamOutput = snapMalformed.output
  store.onStreamFrame('a2', { type: 'start', revision: 1, attemptId: 'att-1', turn: 1, step: 1 } as never)
  store.onStreamFrame('a2', { type: 'chunk', revision: 2, attemptId: 'att-1', chunk: { type: 'text-delta', text: 'transient' } } as never)
  store.onStreamFrame('a2', { type: 'chunk', revision: 3, attemptId: 'att-1', chunk: { type: 'usage', usage: { inputTokens: 77, outputTokens: 3 } } } as never)
  const snapStreaming = store.get('a2')!
  assert.ok(snapStreaming.output.includes('transient'), 'stream text-delta must invalidate cache')
  assert.equal(snapStreaming.tokens?.total, 80, 'stream usage chunk must invalidate tokens cache')
  store.onStreamFrame('a2', { type: 'end', revision: 4, attemptId: 'att-1', outcome: { kind: 'abandoned' } } as never)
  const snapAbandoned = store.get('a2')!
  assert.deepEqual(snapAbandoned.output, beforeStreamOutput, 'restoreAttempt must invalidate output cache')
  assert.equal(snapAbandoned.tokens, undefined, 'clearStreamUsage must invalidate tokens cache')

  // assistant/message (settleAssistant + foldLastUsage) -> llm/retry-started (clearLastUsageOnRetry)
  store.onSessionEvent('a2', {
    type: 'assistant/message',
    seq: 10,
    data: {
      turn: 2,
      step: 1,
      stream: [],
      message: { content: [{ type: 'text', text: 'committed reply' }] },
      usage: { inputTokens: 40, outputTokens: 10 },
    },
  })
  const snapMsg = store.get('a2')!
  assert.ok(snapMsg.output.includes('committed reply'), 'settleAssistant/commitLine must invalidate output cache')
  assert.equal(snapMsg.tokens?.total, 50, 'foldLastUsage must invalidate tokens cache')
  assert.equal(snapMsg.toolCalls, snapMalformed.toolCalls, 'assistant/message keeps toolCalls cached')

  store.onSessionEvent('a2', { type: 'llm/retry-started', seq: 11, data: { turn: 2, step: 1 } })
  assert.equal(store.get('a2')?.tokens, undefined, 'clearLastUsageOnRetry must invalidate tokens cache')

  // setCumulativeTokens set & clear
  store.setCumulativeTokens('a2', { input: 100, output: 20, cacheRead: 30, cacheWrite: 5, total: 155 })
  const snapCum = store.get('a2')!
  assert.equal(snapCum.cumulativeTokens?.total, 155, 'setCumulativeTokens must invalidate cache')
  assert.equal(snapCum.toolCalls, snapMalformed.toolCalls, 'setCumulativeTokens keeps toolCalls cached')
  store.setCumulativeTokens('a2', undefined)
  assert.equal(store.get('a2')?.cumulativeTokens, undefined, 'clearing cumulativeTokens must invalidate cache')

  // linkSession (string sessionId), onDiscovered (existing meta & new), subagent/descriptor, patch
  const beforeLinkTools = store.get('a2')!.toolCalls
  store.linkSession('a2', 'sess-a2-bound')
  const snapLinked = store.get('a2')!
  assert.equal(snapLinked.sessionId, 'sess-a2-bound', 'linkSession string must invalidate cache')
  assert.equal(snapLinked.toolCalls, beforeLinkTools, 'linkSession keeps toolCalls cached')

  store.onDiscovered('a2', { mode: 'continuable', name: 'reviewer/a2' })
  const snapDiscExisting = store.get('a2')!
  assert.equal(snapDiscExisting.mode, 'continuable', 'onDiscovered mode update must invalidate cache')
  assert.equal(snapDiscExisting.name, 'reviewer/a2', 'onDiscovered name update must invalidate cache')
  assert.equal(snapDiscExisting.toolCalls, beforeLinkTools, 'onDiscovered meta update keeps toolCalls cached')

  store.onDiscovered('a3', { label: 'discovered-3', mode: 'one-shot', childCreatedAt: 500 })
  assert.equal(store.get('a3')?.description, 'discovered-3', 'onDiscovered new agent must populate snapshot')

  store.onSpawned('a4', 'subagent', 'deepseek', { runId: 'r4' })
  assert.equal(store.get('a4')?.description, 'subagent task')
  store.onSessionEvent('a4', { type: 'subagent/descriptor', data: { label: 'authoritative-a4' } })
  assert.equal(store.get('a4')?.description, 'authoritative-a4', 'subagent/descriptor must invalidate cache')

  store.patch('a4', { model: 'deepseek-reasoner', effort: 'high' })
  assert.equal(store.get('a4')?.model, 'deepseek-reasoner', 'patch must invalidate cache')
  assert.equal(store.get('a4')?.effort, 'high')

  // finish (onCompleted / onFailed / onCancelled) preserves toolCalls while updating status & settledRuns
  const beforeFinishTools = store.get('a2')!.toolCalls
  store.onFailed('a2', 'boom', 3000)
  const snapFailed = store.get('a2')!
  assert.equal(snapFailed.status, 'failed', 'onFailed must invalidate cache')
  assert.equal(snapFailed.error, 'boom')
  assert.equal(snapFailed.settledRuns?.length, 1)
  assert.equal(snapFailed.toolCalls, beforeFinishTools, 'finish keeps toolCalls cached')

  store.onCancelled('a4', 'user-stop')
  assert.equal(store.get('a4')?.status, 'cancelled', 'onCancelled must invalidate cache')

  // Continuable re-dispatch (new runId) + same-runId refresh
  store.onSpawned('a2', 'subagent', 'deepseek-v4', { runId: 'r2-epoch2', startedAt: 4000 })
  const snapRe = store.get('a2')!
  assert.equal(snapRe.status, 'running', 're-dispatch onSpawned must invalidate cache')
  assert.equal(snapRe.runId, 'r2-epoch2')
  assert.equal(snapRe.toolCalls.length, 0)
  store.onSpawned('a2', 'subagent', 'deepseek-v4-pro', { runId: 'r2-epoch2' })
  assert.equal(store.get('a2')?.model, 'deepseek-v4-pro', 'same-runId onSpawned refresh must invalidate cache')

  // reset clears both states and snapshot caches
  store.reset()
  assert.equal(store.snapshot().length, 0, 'reset must clear snapshotCache')
  assert.equal(store.get('a1'), undefined, 'reset must clear per-agent cache')
}

// ============================================================================
// 3. syncRows: dirty isolation, 1s running tick, settled/unknown freeze, dropRows
// ============================================================================
{
  const realNow = Date.now
  let fakeNow = 10_000
  Date.now = () => fakeNow
  try {
    const state: {
      rows: ChatRow[]
      subagents: readonly SubagentState[]
      subagentCost: unknown[]
      version: number
      emit(): void
      emitStream(): void
    } = {
      rows: [],
      subagents: [],
      subagentCost: [],
      version: 1,
      emit() { this.version += 1 },
      emitStream() { this.version += 1 },
    }
    const fakeAgent = { session: { id: 'parent-1' } }
    const proj = createSubagentProjection(() => state as never, {
      rowIds: { value: 1 },
      agent: () => fakeAgent as never,
      subagents: () => undefined,
      lookupChild: () => undefined,
    })
    proj.onStart({ id: 'c1', runId: 'r1', provider: 'subagent' })
    proj.onStart({ id: 'c2', runId: 'r2', provider: 'subagent' })
    proj.onStart({ id: 'c3', runId: 'r3', provider: 'subagent' })
    proj.onStart({ id: 'c4', runId: 'r4', provider: 'subagent' })
    proj.store.recordTool('c2', { id: 'tc2', name: 'bash', status: 'completed', startedAt: fakeNow })
    proj.onEnd({ id: 'c1', runId: 'r1', stopReason: 'completed' })
    // Simulate a restored carded child whose process exited without completedAt (R3).
    proj.store.patch('c3', { status: 'unknown' })
    proj.syncNow()
    state.emit()

    const readView = createChannelReadView(() => {})
    const view1 = readView(state, state.version)
    const rowOf = (view: typeof view1, id: string) => view.rows.find(r => r.subagent?.agentId === id)
    const subOf = (view: typeof view1, id: string) => view.subagents.find(s => s.agentId === id)
    const c1Row1 = rowOf(view1, 'c1')!
    const c2Row1 = rowOf(view1, 'c2')!
    const c3Row1 = rowOf(view1, 'c3')!
    const c4Row1 = rowOf(view1, 'c4')!
    assert.ok(c1Row1 && c2Row1 && c3Row1 && c4Row1)

    // Same second (+400ms): mutate only c2's output.
    fakeNow += 400
    proj.store.appendOutput('c2', 'stream delta', 'text')
    proj.syncNow()
    state.emit()
    const view2 = readView(state, state.version)
    assert.equal(rowOf(view2, 'c1'), c1Row1, 'settled row must stay structurally shared')
    assert.equal(rowOf(view2, 'c3'), c3Row1, 'unknown-status row without completedAt must stay shared')
    assert.equal(rowOf(view2, 'c4'), c4Row1, 'unchanged running row within same second must stay shared')
    assert.equal(subOf(view2, 'c1'), subOf(view1, 'c1'), 'untouched subagent entry stays shared in O(1)')
    assert.notEqual(rowOf(view2, 'c2'), c2Row1, 'mutated row must refresh')
    assert.equal(rowOf(view2, 'c2')?.subagent?.toolCalls, c2Row1.subagent?.toolCalls, 'output-only update must keep row toolCalls shared in O(1)')

    // Cross 1-second boundary (+1500ms): mutate only c2's output.
    fakeNow += 1500
    proj.store.appendOutput('c2', ' next', 'text')
    proj.syncNow()
    state.emit()
    const view3 = readView(state, state.version)
    assert.equal(rowOf(view3, 'c1'), c1Row1, 'completed row must never dirty across second boundary')
    assert.equal(rowOf(view3, 'c3'), c3Row1, 'unknown row without completedAt must never dirty across second boundary (R3)')
    const c4Row3 = rowOf(view3, 'c4')!
    assert.notEqual(c4Row3, c4Row1, 'running row refreshes durationMs once across 1s boundary')
    assert.equal(c4Row3.subagent?.durationMs, 1900)

    // Same new second (+50ms -> 1950ms, still 1s): non-carded historical subagent update must not dirty state.rows at all.
    fakeNow += 50
    proj.store.onDiscovered('hist-only', { label: 'non-carded' })
    proj.syncNow()
    state.emit()
    const view4 = readView(state, state.version)
    assert.equal(view4.rows, view3.rows, 'syncRows with zero changed carded rows must not dirty state.rows')
    assert.equal(rowOf(view4, 'c4'), c4Row3, 'running row stays shared within new second')

    // dropRows + syncNow cleanly rebuilds all carded rows.
    proj.dropRows()
    state.rows.length = 0
    markChannelReadDirty(state.rows)
    proj.syncNow()
    assert.equal(state.rows.length, 4, 'dropRows followed by syncNow must rebuild all carded rows')
  } finally {
    Date.now = realNow
  }
}

// ============================================================================
// 4. Production createChannel + mountChannelUi integration
// ============================================================================
{
  const child1Session = { id: 'prod-c1', seq: 0, events: [], header: { parentSession: 'prod-parent', origin: 'subagent' } }
  const child2Session = { id: 'prod-c2', seq: 0, events: [], header: { parentSession: 'prod-parent', origin: 'subagent' } }
  const ctx = new Context()
  ;(ctx as unknown as { provide(name: string, value: unknown): () => void }).provide('agents', {
    get(id: string) {
      if (id === 'prod-c1') return { session: child1Session, status: 'running', options: { provider: 'fake', model: 'm1' } }
      if (id === 'prod-c2') return { session: child2Session, status: 'running', options: { provider: 'fake', model: 'm1' } }
      return undefined
    },
  })
  const parent = {
    id: 'prod-parent',
    status: 'idle',
    options: {},
    ctx,
    session: { id: 'prod-parent', seq: 0, events: [], header: {} },
    followup() {},
    steer() {},
    inbox: { remove() {} },
  } as never
  const raw = createChannel(ctx as never, parent, { model: 'm1', cwd: '/tmp/demo', provider: 'fake', activity: false })
  const unregister = registerTuiChannel(ctx, raw)
  const mount = mountChannelUi(ctx, raw, undefined, 'new')
  const emit = (event: string, ...args: unknown[]) =>
    (ctx as unknown as { emit(name: string, ...rest: unknown[]): void }).emit(event, ...args)

  try {
    emit('subagent/start', { id: 'prod-c1', runId: 'pr1', provider: 'fake' })
    emit('subagent/start', { id: 'prod-c2', runId: 'pr2', provider: 'fake' })
    emit('session/event', child1Session, { type: 'tool/call', data: { callId: 'pc1-t1', name: 'Read', arguments: '{}' } })
    emit('session/event', child2Session, { type: 'tool/call', data: { callId: 'pc2-t1', name: 'Grep', arguments: '{}' } })
    emit('subagent/end', { id: 'prod-c1', runId: 'pr1', stopReason: 'completed', lastAssistantMessage: [{ type: 'text', text: 'ok' }] })

    const beforeRows = mount.channel.rows
    const beforeSubs = mount.channel.subagents
    const c1RowBefore = beforeRows.find(r => r.kind === 'subagent' && r.subagent?.agentId === 'prod-c1')!
    const c1SubBefore = beforeSubs.find(s => s.agentId === 'prod-c1')!
    const c2RowToolsBefore = beforeRows.find(r => r.kind === 'subagent' && r.subagent?.agentId === 'prod-c2')!.subagent!.toolCalls
    const c2SubToolsBefore = beforeSubs.find(s => s.agentId === 'prod-c2')!.toolCalls

    // Unrelated main-channel emit keeps mount.channel.subagents and rows exact references in O(1).
    raw.emit()
    assert.equal(mount.channel.subagents, beforeSubs, 'unrelated channel.version bump must reuse frozen subagents array in O(1)')
    assert.equal(mount.channel.rows, beforeRows, 'unrelated channel.version bump must reuse frozen rows array in O(1)')

    // Stream output only on prod-c2 and wait for deferred 16ms flush.
    emit('session/event', child2Session, { type: 'assistant/chunk', data: { chunk: { type: 'text-delta', text: 'streaming token' } } })
    const flushed = await settled(() => mount.channel.subagents.find(s => s.agentId === 'prod-c2')?.output.join('') === 'streaming token')
    assert.ok(flushed, 'stream chunk must flush into mount.channel.subagents')

    const afterRows = mount.channel.rows
    const afterSubs = mount.channel.subagents
    assert.equal(afterRows.find(r => r.kind === 'subagent' && r.subagent?.agentId === 'prod-c1'), c1RowBefore, 'production mount keeps settled subagent row identical')
    assert.equal(afterSubs.find(s => s.agentId === 'prod-c1'), c1SubBefore, 'production mount keeps settled subagent entry identical')
    assert.equal(afterRows.find(r => r.kind === 'subagent' && r.subagent?.agentId === 'prod-c2')?.subagent?.toolCalls, c2RowToolsBefore, 'production mount reuses active row toolCalls on output stream (Q1)')
    assert.equal(afterSubs.find(s => s.agentId === 'prod-c2')?.toolCalls, c2SubToolsBefore, 'production mount reuses active subagent toolCalls on output stream (Q1)')
  } finally {
    mount.dispose()
    unregister()
    raw.releaseContributions()
  }
}

console.log('verify:subagent-incremental-snapshot OK')

// ============================================================================
// 5. Optional production-scale benchmark (--bench only; never runs in CI)
// ============================================================================
if (RUN_BENCH) {
  function buildHeavyProjection() {
    const state: {
      rows: ChatRow[]
      subagents: readonly SubagentState[]
      subagentCost: unknown[]
      version: number
      emit(): void
      emitStream(): void
    } = {
      rows: [],
      subagents: [],
      subagentCost: [],
      version: 1,
      emit() { this.version += 1 },
      emitStream() { this.version += 1 },
    }
    const fakeAgent = { session: { id: 'parent-bench' } }
    const proj = createSubagentProjection(() => state as never, {
      rowIds: { value: 1 },
      agent: () => fakeAgent as never,
      subagents: () => undefined,
      lookupChild: () => undefined,
    })
    const baseTime = Date.now() - 3600_000
    for (let i = 0; i < 93; i++) {
      const id = `agent-${i}`
      proj.onStart({ id, runId: `run-${i}`, provider: 'subagent' })
      for (let t = 0; t < 250; t++) {
        proj.store.recordTool(id, {
          id: `call-${i}-${t}`,
          name: t % 3 === 0 ? 'bash' : 'read',
          status: 'completed',
          startedAt: baseTime + t * 1000,
          endedAt: baseTime + t * 1000 + 500,
          argsPreview: `{"command":"node --test --shard=${i} --step=${t}"}`,
          resultPreview: `ok step ${t}`,
        })
      }
      for (let l = 0; l < 160; l++) {
        proj.store.appendOutput(id, `line ${l} output for ${id}\n`, 'text')
      }
      if (i < 79) proj.onEnd({ id, runId: `run-${i}`, stopReason: 'completed' })
    }
    proj.syncNow()
    return { state, proj }
  }

  const TICKS = 200
  for (const [label, activePerTick] of [['1 active/tick', 1], ['14 active/tick', 14]] as const) {
    const { state, proj } = buildHeavyProjection()
    const readView = createChannelReadView(() => {})
    readView(state, state.version)

    const heap0 = process.memoryUsage().heapUsed
    const t0 = performance.now()
    for (let tick = 0; tick < TICKS; tick++) {
      for (let k = 0; k < activePerTick; k++) {
        const activeId = `agent-${79 + ((tick + k) % 14)}`
        proj.store.appendOutput(activeId, `stream chunk ${tick}-${k}`, 'text')
      }
      proj.syncNow()
      state.version += 1
      readView(state, state.version)
    }
    const elapsedMs = performance.now() - t0
    const heapDeltaMB = (process.memoryUsage().heapUsed - heap0) / 1048576
    console.log(`AFTER (${label}): ${TICKS} ticks across 93 subagents (250 tools each) -> ${elapsedMs.toFixed(1)}ms (${(elapsedMs / TICKS).toFixed(2)}ms/tick), heap delta=${heapDeltaMB.toFixed(1)}MB`)
  }
}
