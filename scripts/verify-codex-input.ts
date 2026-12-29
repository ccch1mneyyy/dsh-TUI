/**
 * Codex session input (docs/codex-backend-design.md §5.7, D8, D9, C0 V6) on
 * the fake app-server: the four placements, the client follow-up queue
 * (FIFO, one turn at a time), steer and its fallback, `now`, the claim of a
 * user row by its client id (nothing optimistic), a failed turn start,
 * retraction, cancel receipts for `user` / `interrupt` (unclaimed steers
 * re-queued or dropped), the forced settle of an unanswered interrupt,
 * images refused, dispose, connection loss and restore, and a resumed
 * thread's replay seed continuing into live numbering.
 *
 * Run: node --import tsx/esm scripts/verify-codex-input.ts
 */
import assert from 'node:assert/strict'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentInput } from '../src/agent/session.js'
import { setLang } from '../src/i18n.js'
import { codexText } from '../src/backends/codex/text.js'
import { FakeRpcError, NO_REPLY } from './lib/codex-fake-app-server.js'
import { CWD, openHarness, THREAD, threadAnswer, tick } from './lib/codex-session-harness.js'
import { settled } from './lib/term-test.mjs'

setLang('en')
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}
const input = (id: string, text: string, extra: Partial<AgentInput> = {}): AgentInput => ({ text, clientMessageId: id, ...extra })
const of = <T extends AgentEvent['type']>(events: readonly AgentEvent[], type: T) =>
  events.filter((event): event is Extract<AgentEvent, { type: T }> => event.type === type)

// ── idle start, claim, queue, steer, now ────────────────────────────────
{
  const h = await openHarness()
  check('subscribe delivers session.ready and the start mode (backlog)', of(h.events(), 'session.ready')[0]?.sessionId === THREAD && of(h.events(), 'mode.changed')[0]?.modeId === 'auto')
  const thread = h.sent('thread/start')[0]!
  check('create: thread/start in the cwd with the default mode (auto = on-request + workspace-write)', thread.cwd === CWD && thread.approvalPolicy === 'on-request' && thread.sandbox === 'workspace-write' && thread.model === undefined)
  const result = await h.session.submit(input('c1', 'hello', { blocks: [{ type: 'text', text: 'hello' }, { type: 'text', text: '<attached file>' }] }), 'followup')
  const start = h.sent('turn/start')[0]!
  check('idle followup → turn/start with the client id', result.accepted && start.clientUserMessageId === 'c1' && start.threadId === THREAD)
  check('every text block is its own text input, typed text first', JSON.stringify(start.input) === JSON.stringify([{ type: 'text', text: 'hello', text_elements: [] }, { type: 'text', text: '<attached file>', text_elements: [] }]))
  check('D8: no user row before the server echoes the client id', of(h.events(), 'user.message').length === 0)
  await h.startTurn('turn-1', 'c1', 'hello')
  const claimBatch = h.batches.find(batch => batch.events.some(event => event.type === 'pending.changed'))
  check('the echoed client id claims the input, ahead of the user row in one batch', claimBatch !== undefined && claimBatch.events[0]!.type === 'pending.changed'
    && (claimBatch.events[0] as Extract<AgentEvent, { type: 'pending.changed' }>).claimed?.[0] === 'c1' && claimBatch.events.some(event => event.type === 'user.message' && event.id === 'c1'))
  // While the turn runs: two follow-ups queue; a steer joins.
  await h.session.submit(input('q1', 'first queued'), 'followup')
  await h.session.submit(input('q2', 'second queued'), 'turn')
  check('running: followup / turn wait in the client queue', h.sent('turn/start').length === 1)
  h.fake.on('turn/steer', () => NO_REPLY)
  const steering = h.session.submit(input('s1', 'steer me'), 'steer')
  const steerRequest = await h.fake.waitForRequest('turn/steer')
  const steer = h.sent('turn/steer')[0]!
  check('running: steer → turn/steer with the expected turn id and client id', steer.expectedTurnId === 'turn-1' && steer.clientUserMessageId === 's1')
  await h.notify('item/started', { turnId: 'turn-1', item: { type: 'userMessage', id: 'item-s1', clientId: 's1', content: [{ type: 'text', text: 'steer me', text_elements: [] }] } })
  check('a steer is claimed when its user message arrives (F10)', of(h.events(), 'pending.changed').some(event => event.claimed?.[0] === 's1') && of(h.events(), 'user.message').some(event => event.id === 's1'))
  h.fake.replyError(steerRequest.id, -32603, 'steer reply lost after input echo')
  const steered = await steering
  check('an echoed steer remains accepted after a late error, without fallback or another settlement', steered.accepted
    && of(h.events(), 'pending.changed').filter(event => event.claimed?.includes('s1')).length === 1
    && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('s1') || event.dropped?.includes('s1'))
    && !of(h.events(), 'notice').some(event => event.text === codexText('codex-steer-fallback')))
  await h.completeTurn('turn-1')
  await tick()
  const starts = h.sent('turn/start')
  check('FIFO: the first queued input starts after the turn completes, one at a time', starts.length === 2 && starts[1]!.clientUserMessageId === 'q1')
  await h.startTurn('turn-2', 'q1', 'first queued')
  await h.completeTurn('turn-2')
  await tick()
  check('FIFO: the next one follows the next completion', h.sent('turn/start').length === 3 && h.sent('turn/start')[2]!.clientUserMessageId === 'q2')
  await h.startTurn('turn-3', 'q2', 'second queued')
  // A refused steer falls back to the queue, said once.
  h.fake.on('turn/steer', params => { throw new FakeRpcError(params.clientUserMessageId === 's3' ? -32602 : -32600, 'cannot steer a compact turn') })
  await h.session.submit(input('s2', 'late steer'), 'steer')
  await h.session.submit(input('s3', 'another'), 'steer')
  check('a refused steer queues as a follow-up, with one notice', of(h.events(), 'notice').filter(event => event.text === codexText('codex-steer-fallback')).length === 1)
  // `now`: front of the queue + interrupt.
  await h.session.submit(input('n1', 'right now'), 'now')
  await tick()
  check('now → interrupt of the running turn', h.sent('turn/interrupt').at(-1)?.turnId === 'turn-3')
  await h.completeTurn('turn-3', 'interrupted')
  await tick()
  check('now → its input runs first after the interrupt', h.sent('turn/start').at(-1)?.clientUserMessageId === 'n1')
  check('retraction: a queued input can be pulled back, a sent one cannot', h.session.capabilities.pendingRetraction?.remove('s3') === true && h.session.capabilities.pendingRetraction?.remove('n1') === false)
  await h.session.dispose()
}

// ── cancel receipts ─────────────────────────────────────────────────────
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('s1', 'unclaimed steer'), 'steer')
  await h.session.submit(input('q1', 'queued'), 'followup')
  const receipt = await h.session.cancel('user')
  check('cancel(user): interrupts the turn', h.sent('turn/interrupt')[0]?.turnId === 'turn-1')
  check('cancel(user): confirmed, the unclaimed steer and the queue still run', receipt.outcome === 'confirmed' && JSON.stringify(receipt.stillQueued) === '["s1","q1"]', receipt)
  await h.completeTurn('turn-1', 'interrupted')
  await tick()
  check('V6: after the interrupt the dropped steer runs first, then the queue', h.sent('turn/start').at(-1)?.clientUserMessageId === 's1')
  await h.startTurn('turn-2', 's1', 'unclaimed steer')
  await h.session.submit(input('s2', 'steer two'), 'steer')
  await h.session.submit(input('q2', 'queued two'), 'followup')
  const drop = await h.session.cancel('interrupt')
  check('cancel(interrupt): confirmed with nothing still queued', drop.outcome === 'confirmed' && drop.stillQueued.length === 0)
  check('cancel(interrupt): the queue is discarded (q1, q2)', of(h.events(), 'pending.changed').some(event => JSON.stringify(event.discarded) === '["q1","q2"]'))
  await h.completeTurn('turn-2', 'interrupted')
  await tick()
  check('cancel(interrupt): the unclaimed steer is discarded at the turn end', of(h.events(), 'pending.changed').some(event => event.discarded?.includes('s2') === true))
  check('cancel(interrupt): nothing starts afterwards', h.sent('turn/start').length === 2)
  // A completed turn records a steer it never echoed: claimed, not lost.
  await h.session.submit(input('c3', 'third'), 'followup')
  await h.startTurn('turn-3', 'c3', 'third')
  await h.session.submit(input('s3', 'quiet steer'), 'steer')
  await h.completeTurn('turn-3')
  check('a steer still unclaimed at a completed turn end is claimed', of(h.events(), 'pending.changed').some(event => event.claimed?.includes('s3') === true))
  // An interrupt nobody answers is settled here after the force window.
  await h.session.submit(input('c4', 'stuck'), 'followup')
  await h.startTurn('turn-4', 'c4', 'stuck')
  await h.session.submit(input('q4', 'after stuck'), 'followup')
  await h.session.cancel('user')
  h.clock.advance(15_000)
  await tick()
  check('forced settle: the turn closes interrupted with a notice, the queue moves on', of(h.events(), 'turn.end').at(-1)?.reason.kind === 'interrupted' && of(h.events(), 'notice').some(event => event.text === codexText('codex-cancel-forced')) && h.sent('turn/start').at(-1)?.clientUserMessageId === 'q4')
  // The server's late traffic for the force-settled turn opens no phantom turn.
  const startsBefore = of(h.events(), 'turn.start').length
  const endsBefore = of(h.events(), 'turn.end').length
  await h.notify('item/started', { turnId: 'turn-4', item: { type: 'agentMessage', id: 'late-1', text: '' } })
  await h.notify('item/agentMessage/delta', { turnId: 'turn-4', itemId: 'late-1', delta: 'late words' })
  await h.notify('item/completed', { turnId: 'turn-4', item: { type: 'agentMessage', id: 'late-1', text: 'late words' } })
  await h.notify('turn/completed', { turn: { id: 'turn-4', items: [], status: 'interrupted', error: null } })
  await tick()
  check('forced settle: a late item / delta / completion of the settled turn is dropped (no phantom turn)', of(h.events(), 'turn.start').length === startsBefore && of(h.events(), 'turn.end').length === endsBefore
    && !h.events().some(event => event.type === 'assistant.delta' || (event.type === 'assistant.message' && JSON.stringify(event).includes('late words'))), h.events().slice(-6))
  await h.session.dispose()
}

// ── review ids and force-close fences ──────────────────────────────────
{
  const h = await openHarness({ configureFake: fake => fake.on('review/start', () => ({ turn: { id: 'review', status: 'inProgress', items: [] } })) })
  await h.session.submit(input('review-command', '/review'), 'followup')
  await h.session.dispose()
  check('dispose does not wait for a review lifecycle notification after delivery stopped', h.session.status === 'disposed' && h.sent('thread/unsubscribe').length === 1)
}

for (const forced of [false, true]) {
  const label = forced ? 'forced review settle' : 'review completion'
  const h = await openHarness({ configureFake: fake => fake.on('review/start', () => NO_REPLY) })
  try {
    const submitting = h.session.submit(input('review-command', '/review'), 'followup')
    const request = await h.fake.waitForRequest('review/start')
    await h.notify('item/started', { turnId: 'review', item: { type: 'enteredReviewMode', id: 'enter-review', review: 'changes' } })
    await h.notify('turn/started', { turn: { id: 'review-lifecycle', status: 'inProgress', items: [] } })
    if (forced) {
      await h.session.cancel('interrupt')
      h.clock.advance(15_000)
      await tick()
    } else {
      await h.completeTurn('review')
    }
    h.fake.reply(request.id, { turn: { id: 'review', status: 'inProgress', items: [] } })
    await submitting
    const starts = of(h.events(), 'turn.start').length
    const ends = of(h.events(), 'turn.end').length
    await h.notify('item/started', { turnId: 'review', item: { type: 'enteredReviewMode', id: 'late-enter-review', review: 'late changes' } })
    await h.notify('item/completed', { turnId: 'review', item: { type: 'enteredReviewMode', id: 'late-enter-review', review: 'late changes' } })
    await h.notify('turn/started', { turn: { id: 'review-lifecycle', status: 'inProgress', items: [] } })
    await h.notify('item/started', { turnId: 'review', item: { type: 'agentMessage', id: 'late-review', text: 'late content' } })
    check(label + ': late review items and lifecycle starts do not reopen the session', h.session.status === 'idle' && of(h.events(), 'turn.start').length === starts && of(h.events(), 'turn.end').length === ends)
    await h.session.submit(input('after-review', 'next input'), 'followup')
    check(label + ': late review/start answers and enteredReviewMode items cannot strand the next input', h.sent('turn/start').at(-1)?.clientUserMessageId === 'after-review')
  } finally { await h.session.dispose() }
}

// ── completion before a turn/start answer ─────────────────────────────
{
  const h = await openHarness({ configureFake: fake => fake.on('turn/start', () => NO_REPLY) })
  try {
    const submitting = h.session.submit(input('early-completion', 'first input'), 'turn')
    const request = await h.fake.waitForRequest('turn/start')
    await h.startTurn('early-turn', 'early-completion', 'first input')
    await h.completeTurn('early-turn')
    await h.session.submit(input('queued-before-answer', 'next input'), 'followup')
    const cancelling = h.session.cancel('user')
    h.fake.reply(request.id, { turn: { id: 'early-turn', status: 'inProgress', items: [] } })
    const submitted = await submitting
    const cancelled = await cancelling
    await tick()
    check('a completed turn start answer cannot revive its id and releases the retained followup',
      submitted.accepted && cancelled.outcome === 'confirmed' && h.sent('turn/interrupt').length === 0
      && JSON.stringify(h.sent('turn/start').map(params => params.clientUserMessageId)) === '["early-completion","queued-before-answer"]'
      && of(h.events(), 'turn.end').length === 1,
      { starts: h.sent('turn/start'), interrupts: h.sent('turn/interrupt'), cancelled })
    // The drained start still owns its pending answer: another input must wait.
    await h.session.submit(input('queued-during-next-start', 'third input'), 'followup')
    check('releasing the old start does not clear the next start wait', h.sent('turn/start').length === 2)
  } finally {
    for (const request of h.fake.requests.filter(request => request.method === 'turn/start')) {
      h.fake.reply(request.id, { turn: { id: 'cleanup-turn', status: 'inProgress', items: [] } })
    }
    await tick()
    await h.session.dispose()
    await h.hub.close()
  }
}

// ── `now` beats a pending steer (review fix) ────────────────────────────
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('s1', 'unclaimed steer'), 'steer')
  await h.session.submit(input('n1', 'right now'), 'now')
  await tick()
  check('now + pending steer: the running turn is interrupted', h.sent('turn/interrupt').at(-1)?.turnId === 'turn-1')
  await h.completeTurn('turn-1', 'interrupted')
  await tick()
  check('now + pending steer: `now` starts first, the dropped steer after it', h.sent('turn/start').at(-1)?.clientUserMessageId === 'n1', h.sent('turn/start').map(start => start.clientUserMessageId))
  await h.startTurn('turn-2', 'n1', 'right now')
  await h.completeTurn('turn-2')
  await tick()
  check('now + pending steer: the steer runs next', h.sent('turn/start').at(-1)?.clientUserMessageId === 's1', h.sent('turn/start').map(start => start.clientUserMessageId))
  await h.session.dispose()
}

// ── failures, images, dispose ───────────────────────────────────────────
{
  const h = await openHarness()
  h.fake.on('turn/start', () => { throw new FakeRpcError(-32602, 'bad input') })
  const refused = await h.session.submit(input('x1', 'nope'), 'followup')
  check('a direct turn/start refusal answers with dropped so the channel keeps the text, and retires no preview itself',
    !refused.accepted && refused.reason?.includes('bad input') === true && refused.dropped === true
    && !of(h.events(), 'pending.changed').some(event => event.discarded !== undefined || event.dropped !== undefined))
  const images = await h.session.submit(input('i1', 'pic', { blocks: [{ type: 'text', text: 'pic' }, { type: 'image' }] }), 'followup').catch((error: unknown) => (error as Error).message)
  check('image blocks without readable facades are refused explicitly', images === codexText('codex-image-unreadable', { name: 'i1' }))
  await h.session.dispose()
  check('dispose: unsubscribes and reports disposed', h.sent('thread/unsubscribe')[0]?.threadId === THREAD && h.session.status === 'disposed')
  const after = await h.session.submit(input('z', 'late'), 'followup').catch((error: unknown) => (error as Error).message)
  check('submit after dispose rejects', after === codexText('codex-session-closed'))
  check('dispose twice is a no-op', (await h.session.dispose(), true))
}

{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  const disposing = h.session.dispose()
  await disposing
  check('dispose during a turn interrupts it first', h.sent('turn/interrupt')[0]?.turnId === 'turn-1')
}

// ── inputs the server drops on its own (#1651) ──────────────────────────
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'queued, then refused'), 'followup')
  h.fake.on('turn/start', () => { throw new FakeRpcError(-32602, 'bad input') })
  await h.completeTurn('turn-1')
  await tick()
  check('a queued input whose turn/start fails is dropped (the channel holds it), not discarded',
    of(h.events(), 'pending.changed').some(event => event.dropped?.[0] === 'q1') && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('q1') === true))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'queued, then unanswered'), 'followup')
  h.fake.on('turn/start', () => NO_REPLY)
  await h.completeTurn('turn-1')
  await tick()
  h.clock.advance(60_001)
  for (let i = 0; i < 3; i += 1) await tick()
  check('a queued input whose turn/start times out stays a discard: the server may still run it',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('q1') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped !== undefined),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'queued, then internal error'), 'followup')
  h.fake.on('turn/start', () => { throw new FakeRpcError(-32603, 'internal error') })
  await h.completeTurn('turn-1')
  await tick()
  check('a queued start failing with an internal error stays a discard: the server may have run it',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('q1') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped !== undefined),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'queued, then cut off'), 'followup')
  h.fake.on('turn/start', () => NO_REPLY)
  await h.completeTurn('turn-1')
  await tick()
  h.fake.crash({ code: 9 })
  for (let i = 0; i < 5; i += 1) await tick()
  check('a queued input whose turn/start the transport cuts off stays a discard: the server may have run it',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('q1') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped !== undefined),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'never echoed'), 'followup')
  await h.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-1', status: 'inProgress', items: [] } })
  h.fake.on('turn/interrupt', () => { throw new FakeRpcError(-32600, 'cannot interrupt') })
  await h.session.submit(input('n1', 'right now'), 'now')
  for (let i = 0; i < 3; i += 1) await tick()
  await h.completeTurn('turn-1')
  await tick()
  check('a `now` whose interrupt failed leaves the turn its own: an input it never echoed ends dropped',
    of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c1') === true) && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c1') === true),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'never echoed'), 'followup')
  const start = await h.fake.waitForRequest('turn/start')
  h.fake.reply(start.id, { turn: { id: 'turn-1' } })
  await tick()
  h.fake.on('turn/interrupt', () => NO_REPLY)
  await h.session.submit(input('n1', 'right now'), 'now')
  const late = await h.fake.waitForRequest('turn/interrupt')
  const before = h.fake.requests.length
  // The server finishes the turn before it reads the interrupt, then refuses
  // the request as too late: the turn ended on its own, not by this client.
  await h.completeTurn('turn-1')
  h.fake.replyError(late.id, -32600, 'no active turn')
  for (let i = 0; i < 3; i += 1) await tick()
  const next = await h.fake.waitForRequest('turn/start', { after: before })
  h.fake.replyError(next.id, -32602, 'locked')
  for (let i = 0; i < 3; i += 1) await tick()
  check('a turn that ended before its interrupt was answered keeps the input dropped, not discarded',
    of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c1') === true) && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c1') === true),
    of(h.events(), 'pending.changed'))
  h.fake.off('turn/interrupt')
  await h.session.dispose()
}
{
  const h = await openHarness({ forceSettleMs: 1000 })
  try {
    await h.session.submit(input('c1', 'first'), 'turn')
    await h.startTurn('turn-1', 'c1', 'first')
    h.fake.on('turn/interrupt', () => NO_REPLY)
    const firstCancel = h.session.cancel('user')
    const oldInterrupt = await h.fake.waitForRequest('turn/interrupt')
    await h.session.submit(input('c2', 'next'), 'followup')
    await h.completeTurn('turn-1')
    await h.startTurn('turn-2', 'c2', 'next')
    // The old success belongs to turn-1 even after turn-2 has started.
    h.fake.reply(oldInterrupt.id, {})
    await firstCancel
    h.fake.on('turn/interrupt', () => ({}))
    const receipt = await h.session.cancel('user')
    h.clock.advance(1001)
    await tick()
    check('a late interrupt success cannot occupy the forced-settle timer of the next turn',
      receipt.outcome === 'confirmed' && h.session.status === 'idle'
        && JSON.stringify(h.sent('turn/interrupt').map(params => params.turnId)) === '["turn-1","turn-2"]'
        && JSON.stringify(of(h.events(), 'turn.end').map(event => event.reason.kind)) === '["completed","interrupted"]')
  } finally {
    await h.session.dispose()
    await h.hub.close()
  }
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'never echoed'), 'followup')
  const start = await h.fake.waitForRequest('turn/start')
  h.fake.reply(start.id, { turn: { id: 'turn-1' } })
  await tick()
  // Two interrupts overlap: the earlier `turn/interrupt` stays unanswered when
  // the later one settles. A boolean flag is cleared by the later reply, so
  // the server's own completion below would read as this client's cancel and
  // file c1 as `discarded` — deleting an input the server never ran.
  let interrupts = 0
  h.fake.on('turn/interrupt', () => {
    interrupts += 1
    return interrupts === 2 ? {} : NO_REPLY
  })
  void h.session.cancel('interrupt')
  await h.fake.waitForRequest('turn/interrupt')
  await h.session.submit(input('n1', 'right now'), 'now')
  await h.fake.waitForRequest('turn/interrupt', { after: h.fake.requests.length - 1 })
  for (let i = 0; i < 3; i += 1) await tick()
  await h.completeTurn('turn-1')
  for (let i = 0; i < 3; i += 1) await tick()
  check('a second interrupt settling does not clear the first one still on the wire: c1 stays dropped',
    of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c1') === true) && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c1') === true),
    of(h.events(), 'pending.changed'))
  h.fake.off('turn/interrupt')
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'never echoed'), 'followup')
  await h.completeTurn('turn-1')
  await tick()
  check('a started input whose user message never showed is dropped when the turn ends on its own',
    of(h.events(), 'pending.changed').some(event => event.dropped?.[0] === 'c1'))
  await h.session.submit(input('c2', 'cancelled before its echo'), 'followup')
  await h.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-2', status: 'inProgress', items: [] } })
  await h.session.cancel('interrupt')
  await h.completeTurn('turn-2', 'interrupted')
  await tick()
  await h.session.submit(input('c3', 'pushed aside by now'), 'followup')
  await h.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-3', status: 'inProgress', items: [] } })
  await h.session.submit(input('n1', 'right now'), 'now')
  await tick()
  await h.completeTurn('turn-3', 'interrupted')
  await tick()
  check('… one a `now` send interrupted is this session\'s discard too, not held as dropped',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c3') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c3') === true),
    of(h.events(), 'pending.changed'))
  check('… one this session cancelled stays a discard',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c2') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c2') === true))
  await h.session.dispose()
}
{
  const h = await openHarness()
  h.fake.on('turn/start', () => NO_REPLY)
  const first = h.session.submit(input('c1', 'refused start'), 'followup')
  const start = await h.fake.waitForRequest('turn/start')
  await h.session.submit(input('n1', 'right now'), 'now')
  h.fake.replyError(start.id, -32602, 'bad input')
  await first
  for (let i = 0; i < 3; i += 1) await tick()
  check('a `now` whose turn/start is refused finds no turn to interrupt', h.sent('turn/interrupt').length === 0)
  h.fake.on('turn/start', () => ({ turn: { id: 'turn-2', status: 'inProgress', itemsView: 'notLoaded', items: [] } }))
  h.session.capabilities.pendingRetraction?.remove('n1')
  await h.session.submit(input('c2', 'never echoed'), 'followup')
  await h.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-2', status: 'inProgress', items: [] } })
  await h.completeTurn('turn-2')
  await tick()
  check('… so the next turn\'s unechoed input still ends dropped, not discarded',
    of(h.events(), 'pending.changed').some(event => event.dropped?.includes('c2') === true) && !of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c2') === true),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'echoed without its id'), 'followup')
  await h.notify('turn/started', { threadId: THREAD, turn: { id: 'turn-1', status: 'inProgress', items: [] } })
  await h.notify('item/started', { turnId: 'turn-1', item: { type: 'userMessage', id: 'item-1', content: [{ type: 'text', text: 'echoed without its id', text_elements: [] }] } })
  await h.completeTurn('turn-1')
  await tick()
  check('a turn that showed a user message without the client id ran its input: a discard, never held as dropped',
    of(h.events(), 'pending.changed').some(event => event.discarded?.includes('c1') === true) && !of(h.events(), 'pending.changed').some(event => event.dropped !== undefined),
    of(h.events(), 'pending.changed'))
  await h.session.dispose()
}
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'parked'), 'followup')
  h.fake.on('thread/resume', () => { throw new FakeRpcError(-32600, 'thread already has an active writer') })
  h.fake.crash({ code: 9 })
  await tick()
  await h.session.submit(input('q2', 'while down'), 'followup')
  h.clock.advance(500)
  await tick()
  await h.hub.ready.catch(() => undefined)
  for (let i = 0; i < 5; i += 1) await tick()
  check('a connection lost for good drops the parked queue (never sent), not discards it',
    of(h.events(), 'pending.changed').some(event => JSON.stringify(event.dropped) === '["q1","q2"]'), of(h.events(), 'pending.changed'))
  await h.session.dispose()
}

// ── connection loss and restore ─────────────────────────────────────────
{
  const h = await openHarness()
  await h.session.submit(input('c1', 'go'), 'followup')
  await h.startTurn('turn-1', 'c1', 'go')
  await h.session.submit(input('q1', 'waits'), 'followup')
  h.fake.on('thread/resume', () => threadAnswer({ initialTurnsPage: { data: [{ id: 'turn-1', status: 'completed', itemsView: 'full', items: [{ type: 'userMessage', id: 'item-c1', clientId: 'c1', content: [{ type: 'text', text: 'go', text_elements: [] }] }] }], nextCursor: null } }))
  h.fake.crash({ code: 9 })
  await tick()
  check('connection lost: the open native turn survives until recovery without a fabricated failure', of(h.events(), 'turn.end').length === 0 && of(h.events(), 'notice').some(event => event.text === codexText('codex-connection-lost')) && h.session.status === 'running')
  await h.session.submit(input('q2', 'while down'), 'followup')
  h.clock.advance(500)
  await tick()
  await h.hub.ready
  await tick()
  await tick()
  check('restore: the thread is resumed on the new child', h.fake.requests.filter(request => request.method === 'thread/resume' && request.generation === 2).length === 1)
  check('restore: a reconnected notice and the queue drains', of(h.events(), 'notice').some(event => event.text === codexText('codex-reconnected')) && h.sent('turn/start').at(-1)?.clientUserMessageId === 'q1')
  await h.session.dispose()
}

{
  const h = await openHarness()
  try {
    await h.session.submit(input('initial', 'original turn'), 'followup')
    await h.startTurn('turn-1', 'initial', 'original turn')
    h.fake.on('turn/steer', () => NO_REPLY)
    const steering = h.session.submit(input('steer-once', 'single steered request'), 'steer')
    await h.fake.waitForRequest('turn/steer')
    // The server consumed the steer, but neither its reply nor user echo
    // arrived before disconnect. Native recovery establishes consumption.
    h.fake.on('thread/resume', () => threadAnswer({ initialTurnsPage: { data: [{
      id: 'turn-1', status: 'completed', itemsView: 'full', error: null,
      items: [
        { type: 'userMessage', id: 'item-initial', clientId: 'initial', content: [{ type: 'text', text: 'original turn', text_elements: [] }] },
        { type: 'userMessage', id: 'item-steer', clientId: 'steer-once', content: [{ type: 'text', text: 'single steered request', text_elements: [] }] },
      ],
    }], nextCursor: null } }))
    h.fake.crash({ code: 9 })
    const result = await steering
    h.clock.advance(500)
    await h.hub.ready
    check('lost steer reply: recovery shows the consumed input once', await settled(() =>
      of(h.events(), 'notice').some(event => event.text === codexText('codex-reconnected'))
      && of(h.events(), 'user.message').filter(event => event.id === 'steer-once').length === 1))
    // Let the existing fake's refresh RPC microtasks reach the queue drain.
    await tick()
    await tick()
    check('lost steer reply: native recovery does not automatically resend the same input',
      h.sent('turn/steer').length === 1 && h.sent('turn/start').length === 1,
      h.fake.requests.filter(request => request.method === 'turn/start' || request.method === 'turn/steer'))
    check('lost steer reply: the receipt remains uncertain, not a definite rejection',
      !result.accepted && result.dropped !== true && result.reason !== undefined, result)
    check('lost steer reply: connection loss settles its pending input once without holding it for retry',
      of(h.events(), 'pending.changed').flatMap(event => event.discarded ?? []).filter(id => id === 'steer-once').length === 1
      && !of(h.events(), 'pending.changed').some(event => event.dropped?.includes('steer-once')),
      of(h.events(), 'pending.changed'))
  } finally {
    await h.session.dispose()
    await h.hub.close()
  }
}

// A steer whose rejection arrives after its turn ended: the turn's end
// settled it first, and the late rejection must not lose or repeat it.
for (const ending of ['completed', 'interrupted'] as const) {
  const h = await openHarness()
  try {
    await h.session.submit(input('a', 'first'), 'followup')
    await h.startTurn('turn-1', 'a', 'first')
    h.fake.on('turn/steer', () => NO_REPLY)
    const steering = h.session.submit(input('late', 'late steer'), 'steer')
    const request = await h.fake.waitForRequest('turn/steer')
    if (ending === 'interrupted') {
      await h.session.submit(input('now', 'right now'), 'now')
      await tick()
    }
    await h.completeTurn('turn-1', ending)
    h.fake.replyError(request.id, -32600, 'no active turn to steer')
    const result = await steering
    await tick()
    if (ending === 'interrupted') {
      await h.startTurn('turn-2', 'now', 'right now')
      await h.completeTurn('turn-2')
      await tick()
    }
    check(`steer rejected after the turn ${ending}: accepted and sent once as a follow-up`, result.accepted
      && h.sent('turn/start').filter(start => start.clientUserMessageId === 'late').length === 1, { result, starts: h.sent('turn/start') })
  } finally {
    await h.session.dispose()
    await h.hub.close()
  }
}

// ── resume: the replay seed and continued numbering ────────────────────
{
  const turns = [
    { id: 'old-2', status: 'completed', itemsView: 'full', startedAt: 1, completedAt: 2, error: null, items: [{ type: 'userMessage', id: 'u2', clientId: 'k2', content: [{ type: 'text', text: 'second', text_elements: [] }] }, { type: 'agentMessage', id: 'm2', text: 'two', phase: 'final_answer' }] },
    { id: 'old-1', status: 'completed', itemsView: 'full', startedAt: 0, completedAt: 1, error: null, items: [{ type: 'userMessage', id: 'u1', clientId: null, content: [{ type: 'text', text: 'first', text_elements: [] }] }, { type: 'agentMessage', id: 'm1', text: 'one', phase: 'final_answer' }] },
  ]
  const h = await openHarness({ resume: threadAnswer({ initialTurnsPage: { data: turns, nextCursor: 'older', backwardsCursor: null }, turnsBackwardsCursor: 'older' }) })
  const resume = h.sent('thread/resume')[0]!
  check('resume: the newest page in full, without turns in the thread', resume.excludeTurns === true && JSON.stringify(resume.initialTurnsPage) === '{"limit":20,"sortDirection":"desc","itemsView":"full"}')
  const history = await h.session.history()
  const users = of(history, 'user.message')
  check('resume: history replays oldest first (ids: client id, else item id)', users.map(event => event.text).join(',') === 'first,second' && users[0]!.id === 'u1' && users[1]!.id === 'k2')
  check('resume: history() hands the seed over once', (await h.session.history()).length === 0)
  await h.session.submit(input('c9', 'next'), 'followup')
  await h.startTurn('turn-9', 'c9', 'next')
  check('resume: live numbering continues after the replay', of(h.events(), 'turn.start').at(-1)?.turn === 3)
  await h.session.dispose()
}

console.log(`\nverify-codex-input OK (${passed} checks)`)
