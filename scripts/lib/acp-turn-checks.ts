/** Prompt replies and the output an agent sends right after them, over a real child-process pipe. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BackendHost } from '../../src/agent/backend.js'
import type { AgentEvent } from '../../src/agent/events.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'

const FAKE_AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const wire = m => JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n'
const send = (...messages) => process.stdout.write(messages.map(wire).join(''))
const update = u => ({ method: 'session/update', params: { sessionId: 'turns', update: u } })
const tool = (sessionUpdate, toolCallId, status) => update({ sessionUpdate, toolCallId, title: toolCallId, kind: 'read', status,
  ...(status === 'completed' ? { content: [{ type: 'content', content: { type: 'text', text: 'ok' } }] } : {}) })
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } })
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'turns' } })
  if (m.method !== 'session/prompt') return
  const text = m.params.prompt[0].text
  if (text === 'crash') process.exit(7)
  // The reply and the agent's next, unsolicited output share one stdout write.
  send(
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'answer' } }),
    text === 'fail' ? { id: m.id, error: { code: -32603, message: 'prompt failed' } } : { id: m.id, result: { stopReason: 'end_turn' } },
    tool('tool_call', text + '-tool', 'in_progress'),
    tool('tool_call_update', text + '-tool', 'completed'),
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'unsolicited' } }),
    update({ sessionUpdate: 'available_commands_update', availableCommands: [{ name: text + '-done' }] }),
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

    for (const [text, reason] of [['ok', 'completed'], ['fail', 'error']] as const) {
      const from = events.length
      const done = until(event => event.type === 'commands.changed' && event.commands[0]?.name === `${text}-done`)
      ok((await session.submit({ text, clientMessageId: text }, 'turn')).accepted, `${text}: the prompt is accepted`)
      await done
      const turn = events.slice(from)
      const userTurn = turn.find(event => event.type === 'turn.start' && event.origin === 'user')?.turn
      const end = turn.findIndex(event => event.type === 'turn.end' && event.turn === userTurn)
      const next = turn.findIndex(event => event.type === 'turn.start' && event.origin === 'system')
      const closing = turn[end]
      ok(end >= 0 && next > end && closing?.type === 'turn.end' && closing.reason.kind === reason, `${text}: the reply closes its turn (${reason}) before the agent's next output`)
      const call = turn.find(event => event.type === 'tool.call')
      ok(call?.type === 'tool.call' && call.turn === userTurn! + 1 && call.step === 1, `${text}: unsolicited output after the reply opens step 1 of a turn of its own`)
    }
    const problem = boundaryProblem(events)
    ok(problem === undefined, problem ?? 'steps pair within their turns')

    // A process exit is not a reply: the session never looks idle on the way to disposed.
    const failure = (event: AgentEvent): boolean => event.type === 'turn.end' && event.reason.kind === 'error'
    let retried: Promise<{ accepted: boolean }> | undefined
    const crashed = until(failure)
    session.subscribe(batch => {
      if (retried === undefined && batch.some(failure)) retried = session.submit({ text: 'again', clientMessageId: 'again' }, 'turn')
    })
    const ends = events.filter(event => event.type === 'turn.end').length
    await session.submit({ text: 'crash', clientMessageId: 'crash' }, 'turn')
    await crashed
    ok(retried !== undefined && !(await retried).accepted, 'an exited agent never exposes an idle session that accepts input')
    await new Promise(resolve => setTimeout(resolve, 20))
    ok(events.filter(event => event.type === 'turn.end').length === ends + 2, 'the exit closes the open turn and the prompt turn once each')
    return checks
  } finally {
    await session.dispose()
    rmSync(dir, { recursive: true, force: true })
  }
}
