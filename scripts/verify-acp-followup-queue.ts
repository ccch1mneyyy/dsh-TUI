/**
 * Falsifiable regression suite for Track 3 serial follow-up queue (ACP):
 *   1. `createSerialFollowupQueue`: bounded capacity (MAX_QUEUED = 20), FIFO
 *      order, targeted remove, takeAll, and busy/re-entrancy guards in drainNext.
 *   2. Real `createChannel` with a fake `inputConcurrency: 'serial'` session:
 *      - capabilities expose `steer: false`, `retractPending: true`;
 *      - while running, submitting 3 follow-ups (including via `steer()`) enqueues
 *        all 3 into `state.pending` as `'followup'` without calling `session.submit`
 *        and without raising any busy error toast;
 *      - `removePending` (Alt+Up) synchronously withdraws the middle item;
 *      - on `[turn.end, session.status('idle')]`, FIFO head auto-submits and
 *        retires via `pending.changed { claimed }`;
 *      - `interruptAndDock` (Esc) synchronously empties the serial queue, docks
 *        previews, cancels the turn, and subsequent `idle` never auto-sends;
 *      - direct `cancel()` clears the serial queue and prevents auto-send on `idle`;
 *      - `session.status('disposed')` clears the serial queue and marks pending
 *        rows as `{ docked: true, orphaned: true }`.
 *   3. Control (`inputConcurrency` omitted / `'concurrent'`): DSH/Claude/Codex
 *      keep `steer: true` and dispatch directly to `session.submit` while busy.
 *
 * Run: pnpm exec tsx scripts/verify-acp-followup-queue.ts
 */
import './lib/fake-home.mjs'
import assert from 'node:assert/strict'
import type { AgentEvent, AgentEventMeta } from '../src/agent/events.js'
import type { AgentInput, AgentSession, SubmitPlacement } from '../src/agent/session.js'
import { createStartingSession } from '../src/agent/starting-session.js'
import { createChannel } from '../src/dsh-adapter/channel.js'
import { createSerialFollowupQueue, MAX_QUEUED, type SerialSubmitResult } from '../src/dsh-adapter/channel/core/followup-queue.js'
import { setLang } from '../src/i18n.js'

setLang('en')

let passed = 0
function check(label: string, ok: boolean, detail?: unknown): void {
  assert.ok(ok, detail === undefined ? label : `${label}: ${JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}

const flush = async (turns = 4): Promise<void> => {
  for (let i = 0; i < turns; i += 1) {
    await new Promise(resolve => setImmediate(resolve))
  }
}

function makeFakeSession(options: {
  readonly backendId: string
  readonly inputConcurrency?: 'concurrent' | 'serial'
  readonly rejectWhenBusy?: boolean
}) {
  const listeners = new Set<(batch: readonly AgentEvent[], meta: AgentEventMeta) => void>()
  const submitted: { readonly input: AgentInput; readonly placement: SubmitPlacement }[] = []
  const cancels: string[] = []
  let status: AgentSession['status'] = 'idle'
  let turnSeq = 0

  const emit = (batch: readonly AgentEvent[], replay = false): void => {
    for (const listener of listeners) listener(batch, { replay })
  }

  const base = createStartingSession(options.backendId, process.cwd())
  const session: AgentSession = {
    ...base,
    ref: { backendId: options.backendId, sessionId: `sess-${options.backendId}` },
    ...(options.inputConcurrency === undefined ? {} : { inputConcurrency: options.inputConcurrency }),
    get status() {
      return status
    },
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async submit(input, placement): Promise<SerialSubmitResult> {
      if (options.rejectWhenBusy === true && status !== 'idle') {
        return { accepted: false, reason: 'busy', dropped: true }
      }
      submitted.push({ input, placement })
      if (options.inputConcurrency === 'serial') {
        turnSeq += 1
        status = 'running'
        const events: AgentEvent[] = [
          { type: 'session.status', status: 'running' },
          { type: 'turn.start', turn: turnSeq, origin: 'user', time: Date.now() },
          ...(input.clientMessageId === undefined
            ? []
            : [{ type: 'pending.changed' as const, items: [], claimed: [input.clientMessageId] }]),
        ]
        emit(events)
      }
      return { accepted: true }
    },
    async cancel(cause) {
      cancels.push(cause)
      return { outcome: 'confirmed', stillQueued: [] }
    },
  }

  const completeTurn = (reason: 'completed' | 'interrupted' = 'completed'): void => {
    status = 'idle'
    emit([
      { type: 'turn.end', turn: Math.max(1, turnSeq), reason: { kind: reason }, time: Date.now() },
      { type: 'session.status', status: 'idle' },
    ])
  }

  const setRunning = (): void => {
    turnSeq += 1
    status = 'running'
    emit([
      { type: 'session.status', status: 'running' },
      { type: 'turn.start', turn: turnSeq, origin: 'user', time: Date.now() },
    ])
  }

  const disposeLive = (): void => {
    status = 'disposed'
    emit([{ type: 'session.status', status: 'disposed' }])
  }

  return { session, submitted, cancels, completeTurn, setRunning, disposeLive }
}

const bareCtx = () => ({
  on: () => () => undefined,
  get: () => undefined,
  logger: { warn: () => undefined, info: () => undefined, debug: () => undefined },
}) as never

// ── 1. Unit tests on createSerialFollowupQueue ───────────────────────────────
{
  const q = createSerialFollowupQueue<string>()
  const dummyInput = (id: string): AgentInput => ({ text: id, blocks: [{ type: 'text', text: id }], clientMessageId: id })
  for (let i = 1; i <= MAX_QUEUED; i += 1) {
    const res = q.enqueue({ id: `m${i}`, input: dummyInput(`m${i}`), origin: 'o' })
    assert.equal(res.ok, true)
  }
  const overflow = q.enqueue({ id: 'overflow', input: dummyInput('overflow'), origin: 'o' })
  check('queue: enforces MAX_QUEUED bound', !overflow.ok && overflow.reason === 'queue-full' && overflow.max === MAX_QUEUED && q.size === MAX_QUEUED, overflow)

  const removed = q.remove('m2')
  check('queue: remove(id) extracts target item', removed?.id === 'm2' && q.size === MAX_QUEUED - 1 && !q.has('m2'))

  const picked = q.takeAll(new Set(['m1', 'm3']))
  check('queue: takeAll(only) extracts matching subset in FIFO order',
    picked.map(item => item.id).join(',') === 'm1,m3' && q.size === MAX_QUEUED - 3 && !q.has('m1') && !q.has('m3'))

  // drainNext refuses when session is busy
  let submittedCount = 0
  const busyRes = await q.drainNext({
    status: 'running',
    submit: async () => { submittedCount += 1; return { accepted: true } },
  })
  check('queue: drainNext returns busy without popping when session is running',
    busyRes.kind === 'busy' && submittedCount === 0 && q.size === MAX_QUEUED - 3)

  // drainNext pops head when idle and guards concurrent re-entrancy
  let releaseSubmit!: () => void
  const firstDrain = q.drainNext({
    status: 'idle',
    submit: () => new Promise<SerialSubmitResult>(resolve => {
      submittedCount += 1
      releaseSubmit = () => resolve({ accepted: true })
    }),
  })
  const reentrantDrain = await q.drainNext({
    status: 'idle',
    submit: async () => { submittedCount += 1; return { accepted: true } },
  })
  check('queue: re-entrant drainNext while in-flight returns busy', reentrantDrain.kind === 'busy' && submittedCount === 1)
  releaseSubmit()
  const settledDrain = await firstDrain
  check('queue: first drainNext submits head (m4) and resets draining flag',
    settledDrain.kind === 'submitted' && settledDrain.entry.id === 'm4' && !q.draining)

  const cleared = q.clear()
  check('queue: clear empties remaining entries', cleared === MAX_QUEUED - 4 && q.size === 0)
}

// ── 2. Channel integration with a fake `serial` session (ACP) ────────────────
{
  const fake = makeFakeSession({ backendId: 'acp-agy', inputConcurrency: 'serial', rejectWhenBusy: true })
  const channel = createChannel(bareCtx(), fake.session, {
    model: 'acp',
    provider: 'acp-agy',
    cwd: process.cwd(),
    activity: false,
    backendLabel: 'Antigravity (ACP)',
  })
  try {
    check('serial channel: capabilities declare steer=false and retractPending=true',
      channel.backendCapabilities.steer === false && channel.backendCapabilities.retractPending === true,
      channel.backendCapabilities)

    // Turn 1 starts while idle -> directly submitted to backend
    channel.submit('turn-1')
    await flush()
    check('serial channel: idle submit goes straight to session.submit and retires pending',
      fake.submitted.length === 1 && fake.submitted[0]!.input.text === 'turn-1' && channel.working && channel.pending.length === 0,
      { submitted: fake.submitted.map(s => s.input.text), working: channel.working, pending: channel.pending })

    // While running, submit 3 follow-ups (including one via steer())
    const notesBefore = channel.notifications.length
    channel.submit('q1')
    channel.steer('q2')
    channel.submit('q3')
    await flush()
    const newNotes = channel.notifications.slice(notesBefore)
    check('serial channel: 3 busy submits queue in state.pending as followup with zero session.submit calls and no busy error',
      fake.submitted.length === 1
      && channel.pending.map(item => item.text).join(',') === 'q1,q2,q3'
      && channel.pending.every(item => item.placement === 'followup' && item.docked !== true)
      && !newNotes.some(note => note.color === 'warning' || note.color === 'error'),
      { submitted: fake.submitted.length, pending: channel.pending, newNotes })

    // Alt+Up: withdraw the middle queued item (q2)
    const q2Id = channel.pending[1]!.id
    const retracted = channel.removePending(q2Id)
    check('serial channel: Alt+Up (removePending) synchronously retracts middle queued item',
      retracted === true && channel.pending.map(item => item.text).join(',') === 'q1,q3',
      channel.pending.map(item => item.text))

    // Turn 1 ends -> idle -> FIFO head (q1) automatically drains and retires pending
    fake.completeTurn('completed')
    await flush()
    check('serial channel: idle auto-drains FIFO head (q1), skips retracted q2, retires q1 pending',
      fake.submitted.map(s => s.input.text).join(',') === 'turn-1,q1'
      && fake.submitted[1]!.placement === 'followup'
      && channel.pending.map(item => item.text).join(',') === 'q3',
      { submitted: fake.submitted.map(s => s.input.text), pending: channel.pending.map(p => p.text) })

    // Enqueue q4 while Turn 2 is running -> pending has [q3, q4]
    channel.submit('q4')
    await flush()
    check('serial channel: q4 appends behind q3 while Turn 2 runs',
      channel.pending.map(item => item.text).join(',') === 'q3,q4')

    // Esc (interruptAndDock): empties serial queue, docks rows, cancels turn
    const dockedCount = channel.interruptAndDock()
    check('serial channel: Esc (interruptAndDock) docks queued rows and cancels session',
      dockedCount === 2
      && channel.pending.length === 2
      && channel.pending.every(item => item.docked === true)
      && fake.cancels.at(-1) === 'interrupt',
      { dockedCount, pending: channel.pending, cancels: fake.cancels })

    // Aborted turn finishes -> idle must NOT auto-send docked/cancelled items
    fake.completeTurn('interrupted')
    await flush()
    check('serial channel: idle after Esc does NOT auto-submit docked items',
      fake.submitted.map(s => s.input.text).join(',') === 'turn-1,q1'
      && channel.pending.length === 2
      && channel.pending.every(item => item.docked === true),
      { submitted: fake.submitted.map(s => s.input.text), pending: channel.pending })

    // Retracting docked q4 still works synchronously
    const q4DockId = channel.pending[1]!.id
    check('serial channel: docked item remains retractable after Esc',
      channel.removePending(q4DockId) === true && channel.pending.map(item => item.text).join(',') === 'q3')

    // Manually delivering remaining docked item (q3) starts Turn 3
    const sentDocked = channel.deliverDocked()
    await flush()
    check('serial channel: deliverDocked sends remaining docked item (q3)',
      sentDocked === 1 && fake.submitted.map(s => s.input.text).join(',') === 'turn-1,q1,q3' && channel.working)

    // Direct cancel() docks serial queue without auto-sending on subsequent idle (P2-b)
    channel.submit('q5-cancel')
    await flush()
    check('serial channel: q5-cancel queued while Turn 3 runs',
      channel.pending.map(item => item.text).join(',') === 'q5-cancel')
    channel.cancel()
    check('serial channel: direct cancel() docks serial queue instead of silently dropping it',
      channel.pending.length === 1
      && channel.pending[0]!.text === 'q5-cancel'
      && channel.pending[0]!.docked === true
      && fake.cancels.at(-1) === 'user',
      channel.pending)
    fake.completeTurn('interrupted')
    await flush()
    check('serial channel: idle after direct cancel() does NOT auto-submit docked q5-cancel',
      fake.submitted.map(s => s.input.text).join(',') === 'turn-1,q1,q3'
      && channel.pending.length === 1
      && channel.pending[0]!.docked === true)
    // Clear docked q5-cancel before Ctrl+Enter tests
    channel.removePending(channel.pending[0]!.id)

    // P1-2: Ctrl+Enter (interruptAndDeliver) auto-drains immediately once the aborted turn settles
    channel.submit('turn-before-ctrl')
    await flush()
    check('serial channel: turn-before-ctrl started',
      fake.submitted.at(-1)?.input.text === 'turn-before-ctrl' && channel.working)
    channel.interruptAndDeliver(['ctrl-redeliver-1'])
    await flush()
    check('serial channel: Ctrl+Enter queues ctrl-redeliver-1 while abort converges',
      channel.pending.map(item => item.text).join(',') === 'ctrl-redeliver-1'
      && fake.cancels.at(-1) === 'interrupt')
    fake.completeTurn('interrupted')
    await flush()
    check('serial channel: idle after Ctrl+Enter abort automatically drains ctrl-redeliver-1 (P1-2)',
      fake.submitted.at(-1)?.input.text === 'ctrl-redeliver-1'
      && channel.pending.length === 0
      && channel.working,
      { submitted: fake.submitted.map(s => s.input.text), pending: channel.pending })

    // P1-3: Pressing Ctrl+Enter TWICE during convergence preserves first re-delivered item in FIFO order
    channel.interruptAndDeliver(['double-ctrl-first'])
    await flush()
    channel.interruptAndDeliver(['double-ctrl-second'])
    await flush()
    check('serial channel: second Ctrl+Enter during convergence keeps first re-delivered item ahead of second (P1-3)',
      channel.pending.map(item => item.text).join(',') === 'double-ctrl-first,double-ctrl-second',
      channel.pending.map(item => item.text))
    fake.completeTurn('interrupted')
    await flush()
    check('serial channel: abort settle drains double-ctrl-first first and keeps double-ctrl-second queued',
      fake.submitted.at(-1)?.input.text === 'double-ctrl-first'
      && channel.pending.map(item => item.text).join(',') === 'double-ctrl-second',
      { submitted: fake.submitted.map(s => s.input.text), pending: channel.pending.map(item => item.text) })
    fake.completeTurn('completed')
    await flush()
    check('serial channel: completing double-ctrl-first auto-drains double-ctrl-second',
      fake.submitted.at(-1)?.input.text === 'double-ctrl-second' && channel.pending.length === 0)
    fake.completeTurn('completed')
    await flush()

    // P2-a: If the drained head is rejected while session stays idle, remaining queued items still drain
    {
      let rejectNext = true
      const origSubmit = fake.session.submit.bind(fake.session)
      const resilientFake = makeFakeSession({ backendId: 'acp-agy', inputConcurrency: 'serial', rejectWhenBusy: true })
      const baseSubmit = resilientFake.session.submit
      const wrappedSession: AgentSession = {
        ...resilientFake.session,
        get status() { return resilientFake.session.status },
        async submit(input, placement) {
          if (input.text === 'bad-head' && rejectNext) {
            rejectNext = false
            return { accepted: false, reason: 'bad image', dropped: true }
          }
          return baseSubmit(input, placement)
        },
      }
      const ch2 = createChannel(bareCtx(), wrappedSession, {
        model: 'acp',
        provider: 'acp-agy',
        cwd: process.cwd(),
        activity: false,
        backendLabel: 'Antigravity (ACP)',
      })
      try {
        ch2.submit('seed-turn')
        await flush()
        ch2.submit('bad-head')
        ch2.submit('good-tail')
        await flush()
        resilientFake.completeTurn('completed')
        await flush()
        await flush()
        check('serial channel: rejected head continues draining good-tail immediately (P2-a)',
          resilientFake.submitted.map(s => s.input.text).join(',') === 'seed-turn,good-tail',
          resilientFake.submitted.map(s => s.input.text))
      } finally {
        ch2.releaseContributions()
      }
      void origSubmit
    }

    // Disposed while queued converts pending to orphaned dock and clears queue
    fake.setRunning()
    channel.submit('q6-orphan')
    await flush()
    check('serial channel: q6-orphan queued while running',
      channel.pending.length === 1 && channel.pending[0]!.docked !== true)
    fake.disposeLive()
    await flush()
    check('serial channel: disposed converts queued item into orphaned dock',
      channel.status === 'disposed'
      && channel.pending.length === 1
      && channel.pending[0]!.docked === true
      && channel.pending[0]!.orphaned === true,
      channel.pending)
  } finally {
    channel.releaseContributions()
  }
}

// ── 3. Control: concurrent session keeps zero-regression behavior ────────────
{
  const fake = makeFakeSession({ backendId: 'codex' })
  const channel = createChannel(bareCtx(), fake.session, {
    model: 'codex',
    provider: 'codex',
    cwd: process.cwd(),
    activity: false,
    backendLabel: 'Codex',
  })
  try {
    check('concurrent control: steer remains true', channel.backendCapabilities.steer === true)
    fake.setRunning()
    channel.submit('c-followup')
    channel.steer('c-steer')
    await flush()
    check('concurrent control: busy submit and steer hit session.submit directly with original placements',
      fake.submitted.length === 2
      && fake.submitted[0]!.input.text === 'c-followup' && fake.submitted[0]!.placement === 'followup'
      && fake.submitted[1]!.input.text === 'c-steer' && fake.submitted[1]!.placement === 'steer',
      fake.submitted.map(s => ({ text: s.input.text, placement: s.placement })))
  } finally {
    channel.releaseContributions()
  }
}

console.log(`\nverify-acp-followup-queue OK (${passed} checks)`)
process.exit(0)
