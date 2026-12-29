/** agy's update_steps uses the existing todo surface, retaining call/result pairing. */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../../src/agent/events.js'
import { createAcpBackend } from '../../src/backends/acp/backend.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'
import { assertAgentEventInvariants } from './agent-event-invariants.js'

const AGENT = String.raw`
const rl = require('node:readline').createInterface({ input: process.stdin })
const send = m => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n')
const update = u => send({ method: 'session/update', params: { sessionId: 'steps', update: u } })
const content = text => [{ type: 'content', content: { type: 'text', text } }]
const call = (id, rawInput) => update({ sessionUpdate: 'tool_call', toolCallId: id, name: 'update_steps', kind: 'other', title: 'Run update_steps', status: 'pending', ...(rawInput === undefined ? {} : { rawInput }) })
const done = (id, fields = {}) => update({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', content: content('updated'), ...fields })
function steps() {
  call('first', { steps: [{ title: 'Read', status: 'completed' }, { title: 'Edit', status: 'in_progress' }, { title: 'Check', status: 'pending' }] })
  done('first')
  done('first')
  call('late')
  done('late')
  update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', rawInput: { steps: [{ title: 'Check', status: 'completed' }] } })
  call('failed', { steps: [] })
  done('failed', { status: 'failed', content: content('not updated') })
  call('malformed', { steps: [{ title: 'Keep the old list', status: 4 }] })
  done('malformed')
  call('clear', { steps: [] })
  done('clear')
  update({ sessionUpdate: 'tool_call', toolCallId: 'same-title', name: 'some_other_tool', kind: 'other', title: 'Run update_steps', status: 'completed', rawInput: { steps: [] }, content: content('ordinary') })
  update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } })
}
rl.on('line', line => {
  const m = JSON.parse(line)
  if (m.method === 'initialize') return send({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
  if (m.method === 'session/new') return send({ id: m.id, result: { sessionId: 'steps' } })
  if (m.method === 'session/load') {
    update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'go' } })
    steps()
    return send({ id: m.id, result: {} })
  }
  if (m.method === 'session/prompt') { steps(); return send({ id: m.id, result: { stopReason: 'end_turn' } }) }
})
`

const canonical = (events: readonly AgentEvent[]) => events
  .filter(event => !['session.ready', 'session.status', 'pending.changed', 'assistant.delta', 'tool.output'].includes(event.type))
  .map(event => { const { time, ...rest } = event as AgentEvent & { time?: number }; return rest })

function verifyInterleavedTodos(): number {
  const histories: AgentEvent[][] = []
  for (const live of [true, false]) {
    const translator = new AcpTranslator('interleaved', undefined, 'agy')
    const events = translator.userPrompt('interleaved#u1', 'go', [], [], live)
    for (const id of ['a', 'b']) events.push(...translator.update({
      sessionUpdate: 'tool_call', toolCallId: id, name: 'update_steps', kind: 'other', status: 'pending',
      rawInput: { steps: [{ title: id, status: 'pending' }] },
    }))
    for (const id of ['b', 'a']) events.push(...translator.update({
      sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'updated' } }],
    }))
    events.push(...translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Done' } }))
    events.push(...(live ? translator.promptEnd({ stopReason: 'end_turn' }) : translator.replayEnd()))
    assertAgentEventInvariants(events)
    assert.deepEqual(events.filter(event => event.type === 'tool.result').map(event => event.callId).sort(), ['a', 'b'], 'interleaved calls still settle exactly once')
    histories.push(events)
  }
  const snapshots = histories.map(events => events.filter(event => event.type === 'todo.write').map(event => event.items))
  assert.deepEqual(snapshots[0], snapshots[1], 'interleaved successful todo snapshots have the same live and replay order')
  assert.deepEqual(snapshots[0], [[{ content: 'a', status: 'pending' }], [{ content: 'b', status: 'pending' }]], 'both snapshots apply in call order, leaving the later list visible')
  return 6
}

export async function verifyAcpAgy(): Promise<number> {
  let checks = verifyInterleavedTodos()
  const ok = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const dir = mkdtempSync(join(tmpdir(), 'verify-acp-agy-'))
  const script = join(dir, 'agent.cjs')
  writeFileSync(script, AGENT)
  const host = { cwd: dir, locale: () => 'en' as const, debug() {}, warn() {} }
  try {
    for (const [key, hostId] of [['agy', undefined], ['other', 'acp-agy']] as const) {
      const backend = createAcpBackend({ key, label: 'Fixture', command: process.execPath, args: [script] }, hostId)
      const live = await backend.open({ kind: 'create', cwd: dir }, host)
      let history: Awaited<ReturnType<typeof backend.open>> | undefined
      try {
        const events: AgentEvent[] = []
        live.subscribe(batch => events.push(...batch))
        let timer: ReturnType<typeof setTimeout> | undefined
        const ended = new Promise<void>((resolve, reject) => {
          timer = setTimeout(() => reject(new Error('agy fixture timed out')), 10_000)
          live.subscribe(batch => { if (batch.some(event => event.type === 'turn.end')) resolve() })
        })
        try {
          ok((await live.submit({ text: 'go', clientMessageId: 'steps#u1' }, 'turn')).accepted, `${key}: submitted once`)
          await ended
        } finally {
          clearTimeout(timer)
        }
        history = await backend.open({ kind: 'resume', sessionId: 'steps', cwd: dir }, host)
        const replay = await history.history()
        for (const [label, rows] of [['live', events], ['replay', replay]] as const) {
          assertAgentEventInvariants(rows, label === 'live' ? { enqueuedInputs: [{ id: 'steps#u1', beforeEvent: 0 }] } : undefined)
          checks += 1
          const calls = rows.filter(event => event.type === 'tool.call')
          const results = rows.filter(event => event.type === 'tool.result')
          ok(calls.length === 6 && results.length === 6 && new Set(results.map(event => event.callId)).size === 6, `${key} ${label}: every call settles once`)
          const todos = rows.filter(event => event.type === 'todo.write')
          if (key === 'agy') {
            ok(calls.filter(event => event.callId !== 'same-title').every(event => event.presentation?.card === 'todo'), `${label}: update_steps uses the todo surface`)
            assert.deepEqual(todos.map(event => event.items), [
              [{ content: 'Read', status: 'completed' }, { content: 'Edit', status: 'in_progress' }, { content: 'Check', status: 'pending' }],
              [{ content: 'Check', status: 'completed' }],
              [],
            ], `${label}: successful snapshots replace, late arguments apply, malformed/failed writes preserve, empty clears`)
            checks += 1
            ok(results.find(event => event.callId === 'failed')?.isError === true, `${label}: the failed todo still has its error result`)
            ok(calls.find(event => event.callId === 'same-title')?.presentation?.card === 'generic', `${label}: a title alone cannot claim the todo surface`)
          } else {
            ok(todos.length === 0 && calls.every(event => event.presentation?.card === 'generic'), `${label}: other agents keep their ordinary tool calls even under an agy-looking host id`)
          }
        }
        assert.deepEqual(canonical(events), canonical(replay), `${key}: live and replay have the same canonical events`)
        checks += 1
      } finally {
        await history?.dispose()
        await live.dispose()
      }
    }
    return checks
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}
