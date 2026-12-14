/** Prompt boundaries and unsolicited output over a real child-process pipe. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AgentSession } from '../../src/agent/session.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'

const FAKE_AGENT = String.raw`
const [outcome, packing, first] = process.env.ACP_TURN_SCENARIO.split(':')
const rl = require('node:readline').createInterface({ input: process.stdin })
const wire = message => JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n'
const send = messages => process.stdout.write(messages.map(wire).join(''))
const update = update => ({ method: 'session/update', params: { sessionId: 'turn-order', update } })
const message = text => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } })
const command = name => update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name }] })
const tool = (sessionUpdate, toolCallId, status) => update({ sessionUpdate, toolCallId, title: toolCallId, kind: 'read', status,
  ...(status === 'completed' ? { content: [{ type: 'content', content: { type: 'text', text: toolCallId + ' result' } }] } : {}) })
let tail
rl.on('line', line => {
  const request = JSON.parse(line)
  if (request.method === undefined) {
    if (request.id !== 1000 || request.error?.code !== -32601) process.exit(2)
    send(tail)
    tail = undefined
    return
  }
  const reply = result => ({ id: request.id, result })
  if (request.method === 'initialize') return send([reply({ protocolVersion: 1, agentCapabilities: {} })])
  if (request.method === 'session/new') return send([reply({ sessionId: 'turn-order' })])
  if (request.method !== 'session/prompt') return send([{ id: request.id, error: { code: -32601, message: 'unsupported' } }])
  if (request.params.prompt[0].text === 'crash') process.exit(7)
  if (request.params.prompt[0].text === 'next') return send([message('next user reply'), reply({ stopReason: 'end_turn' }), command('next-done')])
  const before = [message('user before tool'), tool('tool_call', 'user-tool', 'in_progress'),
    tool('tool_call_update', 'user-tool', 'completed'), message('user after tool')]
  const response = outcome === 'error' ? { id: request.id, error: { code: -32603, message: 'prompt failed' } }
    : reply({ stopReason: outcome === 'cancelled' ? 'cancelled' : 'end_turn' })
  const after = [
    ...(first === 'message' ? [message('autonomous before tool')] : []),
    tool(first === 'update' ? 'tool_call_update' : 'tool_call', 'auto-tool', 'in_progress'),
    tool('tool_call_update', 'auto-tool', 'completed'),
    tool('tool_call_update', 'auto-tool', 'completed'),
    message('autonomous after tool'),
    update({ sessionUpdate: 'usage_update', used: 22, size: 100 }),
    command('auto-done'),
  ]
  if (packing === 'split') {
    // The client must consume the first segment before replying to this barrier.
    tail = after
    return send([...before, response, { id: 1000, method: '_turn_boundary_barrier', params: {} }])
  }
  // Keep the response and all subsequent updates in one small stdout write.
  send([...before, response, ...after])
})
`

function waitForCommand(session: AgentSession, events: readonly AgentEvent[], name: string): Promise<void> {
  const matches = (event: AgentEvent): boolean => event.type === 'commands.changed' && event.commands.some(command => command.name === name)
  if (events.some(matches)) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { unsubscribe(); reject(new Error(`missing ${name}`)) }, 10_000)
    const unsubscribe = session.subscribe(batch => {
      if (!batch.some(matches)) return
      clearTimeout(timer)
      unsubscribe()
      resolve()
    })
  })
}

/** Return a useful counterexample instead of relying on event array offsets. */
function boundaryProblem(events: readonly AgentEvent[]): string | undefined {
  let turn: number | undefined
  let step: number | undefined
  let lastStep = 0
  const seenSteps = new Set<string>()
  for (const event of events) {
    if (event.type === 'turn.start') {
      if (turn !== undefined) return `turn ${event.turn} started before ${turn} ended`
      turn = event.turn
      lastStep = 0
    } else if (event.type === 'step.start') {
      if (event.turn !== turn || step !== undefined || event.step !== lastStep + 1) return `invalid step.start ${event.turn}.${event.step}`
      step = event.step
      lastStep = step
      seenSteps.add(`${event.turn}.${event.step}`)
    } else if (event.type === 'step.end') {
      if (event.turn !== turn || event.step !== step) return `unmatched step.end ${event.turn}.${event.step}`
      step = undefined
    } else if (event.type === 'turn.end') {
      if (event.turn !== turn || step !== undefined) return `unmatched turn.end ${event.turn}`
      turn = undefined
    } else if (event.type === 'assistant.message' || event.type === 'tool.call' || event.type === 'tool.result') {
      if (event.turn !== turn || !seenSteps.has(`${event.turn}.${event.step}`)) return `${event.type} outside its turn/step`
    }
  }
  return undefined
}

export async function verifyAcpTurnBoundaries(): Promise<number> {
  let checks = 0
  const failures: string[] = []
  const check = (value: unknown, label: string): void => { checks += 1; if (!value) failures.push(label) }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-turns-'))
  const agentFile = join(dir, 'agent.cjs')
  writeFileSync(agentFile, FAKE_AGENT)
  const host: BackendHost = { cwd: dir, locale: () => 'en', debug() {}, warn() {} }
  try {
    for (const outcome of ['success', 'error', 'cancelled']) {
      for (const first of outcome === 'cancelled' ? ['message'] : ['message', 'tool', 'update']) {
        let chunkTrace: string | undefined
        for (const packing of ['chunk', 'split']) {
          const scenario = `${outcome}:${packing}:${first}`
          const backend = createAcpBackend({ key: 'turns', label: 'Turns', command: process.execPath, args: [agentFile], env: { ACP_TURN_SCENARIO: scenario } })
          const session = await backend.open({ kind: 'create', cwd: dir }, host)
          try {
            await session.history()
            const events: AgentEvent[] = []
            const unsubscribe = session.subscribe(batch => events.push(...batch))
            check((await session.submit({ text: 'start', clientMessageId: 'start' }, 'turn')).accepted, `${scenario}: prompt accepted`)
            await waitForCommand(session, events, 'auto-done')
            const ended = events.findIndex(event => event.type === 'turn.end' && event.turn === 1)
            const autonomous = events.findIndex(event => event.type === 'turn.start' && event.turn === 2 && event.origin === 'system')
            check(ended >= 0 && autonomous > ended, `${scenario}: prompt reply closes before unsolicited output`)
            check(events.filter(event => event.type === 'turn.end').length === 1, `${scenario}: autonomous output has no invented completion`)
            const usage = events.findIndex(event => event.type === 'context.usage' && event.used === 22)
            check(usage > ended && ended >= 0, `${scenario}: later usage is observed after the prompt boundary`)
            const problem = boundaryProblem(events)
            check(problem === undefined, `${scenario}: ${problem ?? 'valid open boundary sequence'}`)

            check((await session.submit({ text: 'next', clientMessageId: 'next' }, 'turn')).accepted, `${scenario}: a later user prompt is accepted`)
            await waitForCommand(session, events, 'next-done')
            const ends = events.filter((event): event is Extract<AgentEvent, { type: 'turn.end' }> => event.type === 'turn.end')
            check(ends.length === 3 && ends.map(event => event.turn).join() === '1,2,3', `${scenario}: each inferred turn ends exactly once`)
            check(ends[0]?.reason.kind === (outcome === 'error' ? 'error' : outcome === 'cancelled' ? 'interrupted' : 'completed'), `${scenario}: only the matching prompt receives its stop reason`)
            check(ends[1]?.reason.kind === 'other' && ends[1].reason.label === 'unknown', `${scenario}: no stop reason is invented for the autonomous segment`)
            const messages = events.filter((event): event is Extract<AgentEvent, { type: 'assistant.message' }> => event.type === 'assistant.message').filter(event => event.blocks.some(block => block.text?.startsWith('autonomous')))
            check(messages.length > 0 && messages.every(event => event.turn === 2), `${scenario}: autonomous messages retain their own turn`)
            for (const [callId, expectedTurn] of [['user-tool', 1], ['auto-tool', 2]] as const) {
              const calls = events.filter((event): event is Extract<AgentEvent, { type: 'tool.call' }> => event.type === 'tool.call' && event.callId === callId)
              const results = events.filter((event): event is Extract<AgentEvent, { type: 'tool.result' }> => event.type === 'tool.result' && event.callId === callId)
              check(calls.length === 1 && results.length === 1 && calls[0]?.turn === expectedTurn && results[0]?.turn === expectedTurn, `${scenario}: ${callId} has one result in its original turn`)
            }
            check(boundaryProblem(events) === undefined, `${scenario}: all closed steps pair and each turn starts at step one`)
            const trace = JSON.stringify(events, (key, value: unknown) => key === 'time' ? undefined : value)
            if (packing === 'chunk') chunkTrace = trace
            else check(trace === chunkTrace, `${outcome}:${first}: transport partition does not change event order or content`)
            unsubscribe()
          } finally {
            await session.dispose()
          }
        }
      }
    }

    const crashing = createAcpBackend({ key: 'crash', label: 'Crash', command: process.execPath, args: [agentFile], env: { ACP_TURN_SCENARIO: 'success:chunk:message' } })
    const crashed = await crashing.open({ kind: 'create', cwd: dir }, host)
    let crashTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await crashed.history()
      const events: AgentEvent[] = []
      let attempted = false
      const nextAttempt = new Promise<{ accepted: boolean }>((resolve, reject) => {
        crashTimer = setTimeout(() => reject(new Error('missing crash boundary')), 10_000)
        crashed.subscribe(batch => {
          events.push(...batch)
          if (attempted || !batch.some(event => event.type === 'turn.end')) return
          attempted = true
          clearTimeout(crashTimer)
          void crashed.submit({ text: 'next', clientMessageId: 'after-crash' }, 'turn').then(resolve, reject)
        })
      })
      await crashed.submit({ text: 'crash', clientMessageId: 'crash' }, 'turn')
      check(!(await nextAttempt).accepted, 'a process failure never exposes a transient idle session that accepts input')
      check(events.filter(event => event.type === 'turn.start').length === 1 && events.filter(event => event.type === 'turn.end').length === 1, 'process closure ends the pending turn only once')
    } finally {
      clearTimeout(crashTimer)
      await crashed.dispose()
    }

    const translator = new AcpTranslator('replay-boundary')
    const replay = [...translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'partial replay' } }), ...translator.replayEnd()]
    check(replay.some(event => event.type === 'turn.end' && event.reason.kind === 'other' && event.reason.label === 'unknown'), 'a replay ending mid-turn does not claim completed')
    const metadata = translator.update({ sessionUpdate: 'usage_update', used: 1, size: 2 })
    check(!metadata.some(event => event.type === 'turn.start' || event.type === 'turn.end'), 'session metadata alone opens no autonomous turn')
    const next = translator.update({ sessionUpdate: 'tool_call', toolCallId: 'fresh', title: 'Fresh', status: 'completed' })
    check(next.some(event => event.type === 'step.start' && event.turn === 2 && event.step === 1), 'a tool-first turn after replay starts at step one')
    const closed = translator.promptFailed('process exited')
    check(closed.some(event => event.type === 'turn.end' && event.reason.kind === 'error'), 'an actual process error can close an autonomous turn')
    check(boundaryProblem([...replay, ...metadata, ...next, ...closed]) === undefined, 'replay and live boundaries have no stale step')
    assert.deepEqual(failures, [], 'ACP turn boundary failures')
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
