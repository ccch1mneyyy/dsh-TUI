import assert from 'node:assert/strict'
import type { AgentEvent } from '../../src/agent/events.js'
import type { AcpSessionUpdate, AcpToolCallContent } from '../../src/backends/acp/protocol.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'
import { assertAgentEventInvariants } from './agent-event-invariants.js'

const content = (text: string) => [{ type: 'content' as const, content: { type: 'text' as const, text } }]
const results = (events: readonly AgentEvent[]) => events.filter(event => event.type === 'tool.result')
const canonical = (events: readonly AgentEvent[]) => events
  .filter(event => event.type !== 'assistant.delta' && event.type !== 'tool.output')
  .map(event => { const { time, ...rest } = event as AgentEvent & { time?: number }; return rest })

/** ACP tool updates are snapshots; terminal status can precede final content. */
export function verifyAcpToolSettlement(): number {
  let checks = 0
  const check = (condition: unknown, message: string): void => { assert.ok(condition, message); checks += 1 }
  const start = () => {
    const translator = new AcpTranslator('settlement')
    const events = translator.userPrompt('settlement#u1', 'hello', [{ type: 'text', text: 'hello' }])
    return { translator, events }
  }

  // pi-acp's load path sends the terminal call before its formatted result.
  const late = (translator: AcpTranslator): AgentEvent[] => [
    ...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'late', title: 'Read', status: 'completed', rawOutput: { content: 'raw' } }),
    ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed', content: content('expanded result') }),
    ...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'late', status: 'completed' }),
  ]
  {
    const translator = new AcpTranslator('settlement')
    const events = late(translator)
    check(results(events).length === 0, 'a replayed terminal status may still receive content before the boundary')
    events.push(...translator.replayEnd())
    check(results(events).length === 1 && results(events)[0]?.text === 'expanded result', 'late content settles exactly once')
    check(events.filter(event => event.type === 'tool.call').length === 1, 'repeated terminal updates do not repeat the call')
    assertAgentEventInvariants(events)
  }

  // Live, a tool settles as soon as its terminal status carries content.
  {
    const { translator, events } = start()
    events.push(...late(translator))
    check(results(events).length === 1 && results(events)[0]?.text === 'expanded result', 'a live tool settles once its terminal status has content')
    events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    check(results(events).length === 1, 'the turn boundary does not settle it again')
    assertAgentEventInvariants(events)
  }

  // Actual content need not contain text: image and terminal-only results
  // finish the live card as soon as their terminal status is known.
  const nonText: readonly AcpToolCallContent[] = [
    { type: 'content', content: { type: 'image', data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a0N8AAAAASUVORK5CYII=', mimeType: 'image/png' } },
    { type: 'terminal', terminalId: 'terminal-1' },
    { type: 'diff', path: 'file.txt', newText: 'new' },
  ]
  for (const item of nonText) {
    for (const status of ['completed', 'failed'] as const) {
      for (const contentFirst of [true, false]) {
        const { translator, events } = start()
        events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'non-text',
          ...(contentFirst ? { status: 'pending', content: [item] } : { status }) }))
        check(results(events).length === 0, 'a live call waits for both terminal status and content')
        events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'non-text',
          ...(contentFirst ? { status } : { content: [item] }) }))
        check(results(events).length === 1, 'non-text live content settles before the prompt ends')
        check(results(events)[0]?.isError === (status === 'failed'), 'non-text settlement keeps the reported terminal status')
        events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'non-text', status, content: [item] }))
        events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
        check(results(events).length === 1, 'duplicate content and the prompt boundary do not settle a non-text call again')
        assertAgentEventInvariants(events)
      }
    }
  }
  {
    const replay = new AcpTranslator('non-text-replay')
    const events = replay.update({ sessionUpdate: 'tool_call', toolCallId: 'image', status: 'completed', content: [nonText[0]!] })
    check(results(events).length === 0, 'non-text replay still waits for late content')
    events.push(...replay.update({ sessionUpdate: 'tool_call_update', toolCallId: 'image', content: content('formatted result') }))
    events.push(...replay.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'next' } }))
    check(results(events).length === 1 && results(events)[0]?.text === 'formatted result', 'replay settles the latest replacement when the agent moves on')
    events.push(...replay.replayEnd())
    assertAgentEventInvariants(events)
  }

  // Omitted/null values preserve snapshots; a new content array replaces it.
  {
    const { translator, events } = start()
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'snapshot', status: 'pending', content: content('old'), rawOutput: 'raw' }))
    events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'snapshot', content: content('new') }))
    events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'snapshot', status: 'failed', content: null, rawOutput: null }))
    events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    const result = results(events)[0]
    check(result?.text === 'new' && result.isError && result.errorText === 'new', 'content snapshots replace instead of concatenate and survive status-only updates')
    assertAgentEventInvariants(events)
    const raw = start()
    raw.events.push(...raw.translator.update({ sessionUpdate: 'tool_call', toolCallId: 'raw', status: 'pending', rawOutput: 'retained' }))
    raw.events.push(...raw.translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'raw', status: 'completed', rawOutput: null }))
    raw.events.push(...raw.translator.promptEnd({ stopReason: 'end_turn' }))
    check(results(raw.events)[0]?.text === 'retained', 'null rawOutput leaves the reported value unchanged')
  }

  // Once a snapshot is replaced, its suffix must not extend the old preview.
  {
    const { translator, events } = start()
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'replacement', status: 'pending', content: content('old') }))
    for (const text of ['old prefix', 'new', 'new tail', 'new tail']) {
      events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'replacement', content: content(text) }))
    }
    check(events.filter(event => event.type === 'tool.output').map(event => event.text).join('') === 'old prefix', 'non-prefix replacement cannot append a suffix onto stale live output')
    events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'replacement', status: 'completed' }))
    events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    check(results(events)[0]?.text === 'new tail', 'the result replaces stale live output with the final snapshot')
  }

  // Independent status/content/raw-output updates commute at the boundary.
  const updates: AcpSessionUpdate[] = [
    { sessionUpdate: 'tool_call_update', toolCallId: 'ordered', status: 'completed' },
    { sessionUpdate: 'tool_call_update', toolCallId: 'ordered', content: content('final') },
    { sessionUpdate: 'tool_call_update', toolCallId: 'ordered', rawOutput: { bytes: 5 } },
  ]
  let expected: unknown
  for (const order of [[0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]]) {
    const { translator, events } = start()
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'ordered', title: 'Read', status: 'pending' }))
    for (const index of order) events.push(...translator.update(updates[index]!))
    events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    const actual = canonical(events)
    if (expected === undefined) expected = actual
    else assert.deepEqual(actual, expected, 'independent tool fields produce the same canonical stream')
    assertAgentEventInvariants(events)
    checks += 1
  }

  {
    const { translator, events } = start()
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'pending' }))
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'b', status: 'pending' }))
    events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'b', status: 'completed', content: content('B') }))
    events.push(...translator.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'continuing' } }))
    events.push(...translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', content: content('A'), status: 'completed' }))
    events.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    check(results(events).map(event => `${event.callId}:${event.step}:${event.text}`).join() === 'b:1:B,a:1:A', 'interleaved live tools settle as they finish, at their original steps')
    assertAgentEventInvariants(events)
    check(translator.promptEnd({ stopReason: 'end_turn' }).length === 0, 'a repeated prompt result cannot settle a closed turn')
    const old = translator.update({ sessionUpdate: 'tool_call_update', toolCallId: 'a', status: 'completed', content: content('late duplicate') })
    check(old.length === 0, 'a late update for an already settled call does not create another turn')
    const second = translator.userPrompt('second', 'again', [{ type: 'text', text: 'again' }])
    second.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'a', status: 'completed' }))
    second.push(...translator.promptEnd({ stopReason: 'end_turn' }))
    check(results(second).length === 0, 'a repeated session-scoped call id cannot settle in a later turn')
    assertAgentEventInvariants([...events, ...second])
  }

  {
    const { translator, events } = start()
    events.push(...translator.update({ sessionUpdate: 'tool_call', toolCallId: 'interrupted', status: 'in_progress', content: content('partial') }))
    events.push(...translator.promptEnd({ stopReason: 'cancelled' }))
    check(results(events).length === 1 && results(events)[0]?.isError && results(events)[0]?.text === 'partial', 'cancellation retires an unfinished tool once and preserves its content')
    assertAgentEventInvariants(events)
  }

  {
    const live = start()
    const replay = new AcpTranslator('settlement')
    const history = replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'hel' } })
    history.push(...replay.update({ sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'lo' } }))
    const stream: AcpSessionUpdate[] = [
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'checking' } },
      { sessionUpdate: 'tool_call', toolCallId: 'replay', title: 'Read', status: 'completed' },
      { sessionUpdate: 'tool_call_update', toolCallId: 'replay', content: content('found') },
      { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } },
    ]
    for (const update of stream) {
      live.events.push(...live.translator.update(update))
      history.push(...replay.update(update))
    }
    live.events.push(...live.translator.promptEnd({ stopReason: 'end_turn' }))
    history.push(...replay.replayEnd())
    assert.deepEqual(canonical(live.events), canonical(history), 'live and replay preserve the same canonical stream')
    assertAgentEventInvariants(history)
    checks += 1
  }
  return checks
}
