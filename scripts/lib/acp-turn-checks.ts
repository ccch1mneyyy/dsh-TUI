/** Prompt replies, the output an agent sends right after them, cancellation before sending, and exit, over a real child-process pipe. */
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { mock } from 'node:test'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
if (process.argv[2]) require('node:fs').writeFileSync(process.argv[2], String(process.pid))
const rl = require('node:readline').createInterface({ input: process.stdin })
const wire = m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'
const send = (...messages) => process.stdout.write(messages.map(wire).join(''))
const update = u => ({ method: 'session/update', params: { sessionId: 'turns', update: u } })
const tool = (sessionUpdate, toolCallId, status) => update({ sessionUpdate, toolCallId, title: toolCallId, kind: 'read', status,
  ...(status === 'completed' ? { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] } : {}) })
const seen = []
let pendingPrompt
let earlyCancel = false
rl.on('line', line => {
  const m = JSON.parse(line)
  if (process.env.ACP_TURN_TRACE) require('node:fs').appendFileSync(process.env.ACP_TURN_TRACE, JSON.stringify(m) + '\n')
  // Exit only once the client has read everything before the barrier.
  if (m.method === undefined && m.id === 'barrier') process.exit(7)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { promptCapabilities: { image: true } } } })
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'turns' } })
  if (m.method === 'session/cancel') {
    if (pendingPrompt === undefined) earlyCancel = true
    else { send({ id: pendingPrompt, result: { stopReason: 'cancelled' } }); pendingPrompt = undefined }
    return
  }
  if (m.method !== 'session/prompt') return
  const text = m.params.prompt[0].text
  seen.push(text)
  if (text === 'cancel-from-event') {
    if (earlyCancel) return send({ id: m.id, result: { stopReason: 'end_turn' } })
    pendingPrompt = m.id
    return
  }
  if (text === 'bye') return send({ id: m.id, result: { stopReason: 'end_turn' } }, tool('tool_call', 'bye-tool', 'in_progress'), { id: 'barrier', method: '_barrier', params: {} })
  // The reply and the agent's next, unsolicited output share one stdout write.
  send(
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } }),
    text === 'fail' ? { id: m.id, error: { code: -32603, message: 'prompt failed' } } : { id: m.id, result: { stopReason: 'end_turn' } },
    tool('tool_call', text + '-tool', 'in_progress'),
    tool('tool_call_update', text + '-tool', 'completed'),
    ...(text === 'ok' ? [] : [update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unsolicited' } })]),
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: text + '-done', description: seen.join() }] }),
  )
})
`

/** Every step starts at 1 inside an open turn, and each step.end pairs with its start. */
function boundaryProblem(events: readonly AgentEvent[]): string | undefined {
  let turn: number | undefined
  let step: number | undefined
  let last = 0
  for (const event of events) {
    if (event.type === 'turn.start') {
      if (turn !== undefined) return `turn ${event.turn} started inside turn ${turn}`
      turn = event.turn
      last = 0
    } else if (event.type === 'step.start') {
      if (event.turn !== turn || step !== undefined || event.step !== last + 1) return `invalid step.start ${event.turn}.${event.step}`
      step = last = event.step
    } else if (event.type === 'step.end') {
      if (event.turn !== turn || event.step !== step) return `unmatched step.end ${event.turn}.${event.step}`
      step = undefined
    } else if (event.type === 'turn.end') {
      if (event.turn !== turn || step !== undefined) return `unmatched turn.end ${event.turn}`
      turn = undefined
    } else if (event.type === 'tool.call' && (event.turn !== turn || event.step !== step)) {
      return `tool.call outside its step ${event.turn}.${event.step}`
    }
  }
  return undefined
}

export async function verifyAcpTurnBoundaries(): Promise<number> {
  let checks = 0
  const ok = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-turns-'))
  const agentFile = join(dir, 'agent.cjs')
  writeFileSync(agentFile, FAKE_AGENT)
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  const backend = createAcpBackend({ key: 'turns', label: 'Turns', command: process.execPath, args: [agentFile] })
  const session = await backend.open({ kind: 'create', cwd: dir }, host)
  try {
    await session.history()
    const events: AgentEvent[] = []
    const waiters: { test(event: AgentEvent): boolean; resolve(): void }[] = []
    session.subscribe(batch => {
      events.push(...batch)
      for (const waiter of [...waiters]) {
        if (!batch.some(waiter.test)) continue
        waiters.splice(waiters.indexOf(waiter), 1)
        waiter.resolve()
      }
    })
    const until = (test: (event: AgentEvent) => boolean): Promise<void> => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('timed out waiting for the agent')), 10_000)
      waiters.push({ test, resolve: () => { clearTimeout(timer); resolve() } })
    })

    // Cancelled before it was sent: withdrawn here, the agent never sees it.
    const withdrawn = session.submit({ text: 'withdrawn', clientMessageId: 'withdrawn' }, 'turn')
    await session.cancel('user')
    const receipt = await withdrawn
    ok(!receipt.accepted && receipt.reason === 'cancelled' && session.status === 'idle', 'a prompt cancelled before it was sent is withdrawn')

    for (const [text, reason] of [['ok', 'completed'], ['fail', 'error']] as const) {
      const from = events.length
      const done = until(event => event.type === 'commands.changed' && event.commands[0]?.name === `${text}-done`)
      ok((await session.submit({ text, clientMessageId: text }, 'turn')).accepted, `${text}: the prompt is accepted`)
      await done
      const turn = events.slice(from)
      const userStart = turn.find(event => event.type === 'turn.start' && event.origin === 'user')
      const userTurn = userStart?.type === 'turn.start' ? userStart.turn : undefined
      const end = turn.findIndex(event => event.type === 'turn.end' && event.turn === userTurn)
      const next = turn.findIndex(event => event.type === 'turn.start' && event.origin === 'system')
      const closing = turn[end]
      ok(end >= 0 && next > end && closing?.type === 'turn.end' && closing.reason.kind === reason, `${text}: the reply closes its turn (${reason}) before the agent's next output`)
      const call = turn.find(event => event.type === 'tool.call')
      ok(call?.type === 'tool.call' && call.turn === userTurn! + 1 && call.step === 1, `${text}: unsolicited output after the reply opens step 1 of a turn of its own`)
      if (text === 'ok') ok(turn.filter(event => event.type === 'tool.result' && event.callId === 'ok-tool').length === 1, 'a completed live tool after the reply settles without later assistant output')
    }
    const listed = events.find(event => event.type === 'commands.changed' && event.commands[0]?.name === 'fail-done')
    ok(listed?.type === 'commands.changed' && listed.commands[0]?.description === 'ok,fail', 'the agent only ever received the prompts that were sent')
    const problem = boundaryProblem(events)
    ok(problem === undefined, problem ?? 'steps pair within their turns')

    // The agent exits while idle, its own turn still open: the final events
    // already see a disposed session, and the pending tool settles before the end.
    const failure = (event: AgentEvent): boolean => event.type === 'turn.end' && event.reason.kind === 'error'
    let retried: Promise<{ accepted: boolean; reason?: string }> | undefined
    session.subscribe(batch => {
      if (retried === undefined && batch.some(failure)) retried = session.submit({ text: 'again', clientMessageId: 'again' }, 'turn')
    })
    const from = events.length
    const gone = until(event => event.type === 'session.status' && event.status === 'disposed')
    await session.submit({ text: 'bye', clientMessageId: 'bye' }, 'turn')
    await gone
    const retry = await retried
    ok(retry?.accepted === false && retry.reason === 'disposed', 'a listener of the final events cannot submit to an exited agent')
    const tail = events.slice(from).map(event => event.type === 'tool.result' ? `result:${event.callId}` : failure(event) ? 'failed' : event.type)
    ok(tail.indexOf('result:bye-tool') >= 0 && tail.indexOf('result:bye-tool') < tail.indexOf('failed') && tail.indexOf('failed') < tail.indexOf('session.status', tail.indexOf('failed')), 'the pending tool and the turn settle before the session reports disposed')

    // A synchronous observer can cancel as soon as the accepted input is published.
    const traceFile = join(dir, 'submit-cancel.jsonl')
    writeFileSync(traceFile, '')
    const observed = await createAcpBackend({ key: 'turns', label: 'Turns', command: process.execPath, args: [agentFile], env: { ACP_TURN_TRACE: traceFile } }).open({ kind: 'create', cwd: dir }, host)
    let resolveEnd!: (reason: string) => void
    let cancelTimer: ReturnType<typeof setTimeout> | undefined
    const cancelledAtStart = new Promise<string>((resolve, reject) => {
      resolveEnd = resolve
      cancelTimer = setTimeout(() => reject(new Error('cancelled prompt did not end')), 10_000)
    })
    observed.subscribe(batch => {
      if (batch.some(event => event.type === 'user.message')) void observed.cancel('user')
      for (const event of batch) if (event.type === 'turn.end') resolveEnd(event.reason.kind)
    })
    try {
      const accepted = await observed.submit({ text: 'cancel-from-event', clientMessageId: 'cancel-from-event' }, 'turn')
      const reason = await cancelledAtStart
      const wire = readFileSync(traceFile, 'utf8').trim().split('\n').map(line => (JSON.parse(line) as { method: string }).method)
      assert.deepEqual({ accepted: accepted.accepted, wire, reason }, {
        accepted: true, wire: ['initialize', 'session/new', 'session/prompt', 'session/cancel'], reason: 'interrupted',
      }, 'the accepted prompt reaches the agent before cancellation requested by its own event listener')
      checks += 1
    } finally {
      clearTimeout(cancelTimer)
      await observed.dispose()
    }

    // Cancelled or disposed while the prompt's images are still being read: nothing is sent.
    const late = await backend.open({ kind: 'create', cwd: dir }, host)
    let release!: (bytes: Uint8Array) => void
    let signal: AbortSignal | undefined
    const image = { id: 'image', width: 1, height: 1, read: (abort?: AbortSignal) => { signal = abort; return new Promise<Uint8Array>(resolve => { release = resolve }) } }
    const cancelled = late.submit({ text: 'late', clientMessageId: 'late', images: [image] }, 'turn')
    await late.cancel('user')
    ok(signal?.aborted === true && late.status === 'idle', 'cancelling while images are read aborts the read and frees the session')
    release(new Uint8Array([1]))
    ok((await cancelled).reason === 'cancelled', 'the withdrawn input is not sent once its image arrives')
    const disposed = late.submit({ text: 'late', clientMessageId: 'late-2', images: [image] }, 'turn')
    await late.dispose()
    const aborted = signal?.aborted === true
    release(new Uint8Array([1]))
    const refused = await disposed
    ok(aborted && !refused.accepted && refused.reason === 'disposed', 'disposal aborts the image read and refuses its late result as disposed')

    // Unexpected child exit must withdraw the same local preparation.
    const pidFile = join(dir, 'image-reader.pid')
    const exitingBackend = createAcpBackend({ key: 'turns', label: 'Turns', command: process.execPath, args: [agentFile, pidFile] })
    const exiting = await exitingBackend.open({ kind: 'create', cwd: dir }, host)
    const reading = exiting.submit({ text: 'image-exit', clientMessageId: 'image-exit', images: [image] }, 'turn')
    let timer: ReturnType<typeof setTimeout> | undefined
    const goneWhileReading = new Promise<void>((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('agent did not exit during image read')), 10_000)
      exiting.subscribe(batch => { if (batch.some(event => event.type === 'session.status' && event.status === 'disposed')) resolve() })
    })
    try {
      process.kill(Number(readFileSync(pidFile, 'utf8')))
      await goneWhileReading
      const aborted = signal?.aborted === true
      release(new Uint8Array([1]))
      ok(aborted && (await reading).reason === 'disposed', 'child exit aborts image preparation and preserves the disposed reason')
    } finally {
      clearTimeout(timer)
      release(new Uint8Array([1]))
      await reading
      await exiting.dispose()
    }

    // An ignored session/cancel times out, warns, terminates the agent, and
    // ends the turn once; normal prompt completion and dispose clear the timer.
    const stuckAgent = join(dir, 'stuck-cancel.cjs')
    writeFileSync(stuckAgent, String.raw`
require('node:fs').writeFileSync(process.argv[2], String(process.pid))
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
let pendingPrompt
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'stuck' } })
  if (m.method === 'session/prompt') {
    pendingPrompt = m.id
    if (m.params.prompt[0].text === 'responsive') return
    return
  }
  if (m.method === 'session/cancel') {
    if (process.env.ACP_CANCEL_MODE === 'responsive' && pendingPrompt !== undefined) {
      send({ id: pendingPrompt, result: { stopReason: 'cancelled' } })
      pendingPrompt = undefined
    }
    process.stderr.write('cancel-seen\n')
  }
})
`)
    const warnings: string[] = []
    let cancelSeen = Promise.withResolvers<void>()
    const cancelHost: BackendHost = {
      cwd: dir,
      locale: () => 'en',
      debug() {},
      warn: line => { warnings.push(line) },
      stderr: line => { if (line === 'cancel-seen') cancelSeen.resolve() },
    }
    const responsivePid = join(dir, 'responsive.pid')
    const responsive = await createAcpBackend({
      key: 'turns', label: 'Turns', command: process.execPath, args: [stuckAgent, responsivePid],
      env: { ACP_CANCEL_MODE: 'responsive' },
    }).open({ kind: 'create', cwd: dir }, cancelHost)
    try {
      const ended = new Promise<void>(resolve => {
        responsive.subscribe(batch => { if (batch.some(e => e.type === 'turn.end')) resolve() })
      })
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        await responsive.submit({ text: 'responsive', clientMessageId: 'rc1' }, 'turn')
        await responsive.cancel('user')
        await ended
        mock.timers.tick(20_000)
        ok(warnings.length === 0 && responsive.status === 'idle', 'a prompt that settles after session/cancel clears the cancel fallback timer')
      } finally {
        mock.timers.reset()
      }
    } finally {
      await responsive.dispose()
    }

    cancelSeen = Promise.withResolvers<void>()
    const disposedPid = join(dir, 'disposed-cancel.pid')
    const disposedCancel = await createAcpBackend({
      key: 'turns', label: 'Turns', command: process.execPath, args: [stuckAgent, disposedPid],
    }).open({ kind: 'create', cwd: dir }, cancelHost)
    mock.timers.enable({ apis: ['setTimeout'] })
    try {
      await disposedCancel.submit({ text: 'ignore', clientMessageId: 'dc1' }, 'turn')
      await disposedCancel.cancel('user')
      await cancelSeen.promise
      await disposedCancel.dispose()
      mock.timers.tick(20_000)
      ok(warnings.length === 0, 'dispose clears a pending cancel fallback timer')
    } finally {
      mock.timers.reset()
    }

    cancelSeen = Promise.withResolvers<void>()
    const stuckPidFile = join(dir, 'stuck.pid')
    const stuck = await createAcpBackend({
      key: 'turns', label: 'Turns', command: process.execPath, args: [stuckAgent, stuckPidFile],
    }).open({ kind: 'create', cwd: dir }, cancelHost)
    const stuckEvents: AgentEvent[] = []
    const stuckDisposed = Promise.withResolvers<void>()
    stuck.subscribe(batch => {
      stuckEvents.push(...batch)
      if (batch.some(e => e.type === 'session.status' && e.status === 'disposed')) stuckDisposed.resolve()
    })
    try {
      const stuckPid = Number(readFileSync(stuckPidFile, 'utf8'))
      mock.timers.enable({ apis: ['setTimeout'] })
      try {
        ok((await stuck.submit({ text: 'ignore', clientMessageId: 'sc1' }, 'turn')).accepted, 'stuck cancel prompt accepted')
        await stuck.cancel('user')
        await cancelSeen.promise
        // A second cancel while waiting keeps the original timer without duplicating warnings.
        await stuck.cancel('user')
        mock.timers.tick(15_000)
      } finally {
        mock.timers.reset()
      }
      await stuckDisposed.promise
      await stuck.dispose()
      const turnEnds = stuckEvents.filter(e => e.type === 'turn.end')
      ok(warnings.length === 1 && /session\/cancel timed out/u.test(warnings[0]!), 'an ignored session/cancel emits a single timeout warning')
      ok(turnEnds.length === 1 && turnEnds[0]!.type === 'turn.end' && turnEnds[0]!.reason.kind === 'error', 'an ignored session/cancel ends the turn once with error')
      ok(stuck.status === 'disposed', 'an ignored session/cancel disposes the session')
      let exited = false
      try { process.kill(stuckPid, 0) } catch (error) { exited = (error as NodeJS.ErrnoException).code === 'ESRCH' }
      ok(exited, 'an ignored session/cancel terminates the stuck agent process')
    } finally {
      await stuck.dispose()
    }
    return checks
  } finally {
    await session.dispose()
    await rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
}
