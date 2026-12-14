import assert from 'node:assert/strict'
import type { AgentEvent } from '../../src/agent/events.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'

export function verifyAcpUsage(): number {
  let checks = 0
  const check = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const end = (events: AgentEvent[]) => events.find((event): event is Extract<AgentEvent, { type: 'turn.end' }> => event.type === 'turn.end')
  const reports = (events: AgentEvent[]) => events.filter((event): event is Extract<AgentEvent, { type: 'usage' }> => event.type === 'usage')
  const translator = new AcpTranslator('usage')
  check(translator.update({ sessionUpdate: 'usage_update', used: 0, size: 100, cost: { amount: 1, currency: 'credits' } }).every(e => e.type === 'context.usage'), 'idle usage does not fabricate a turn')
  translator.userPrompt('one', '', [])
  translator.update({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 1.5, currency: 'credits' } })
  translator.update({ sessionUpdate: 'usage_update', used: 20, size: 100, cost: { amount: 1.5, currency: 'credits' } })
  const firstEvents = translator.promptEnd({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0, cachedReadTokens: 4 } })
  const first = end(firstEvents)
  check(first?.cost?.amount === 1.5 && first.cost.currency === 'credits' && first.cost.source === 'backend', 'cumulative cost replaces repeated reports rather than summing them')
  check(first?.usage?.input === 10 && first.usage.output === 0 && first.usage.cacheRead === 4 && first.usage.cacheWrite === undefined, 'zero and unknown prompt counts remain distinct')
  const firstReports = reports(firstEvents)
  check(firstReports.length === 1 && firstReports[0]?.usage.input === 10 && firstReports[0].usage.output === 0 && firstReports[0].usage.cacheRead === 4 && firstReports[0].usage.cacheWrite === undefined, 'prompt counts reach the standalone usage event consumed by the shared ledger')
  check(firstReports[0]?.turn === 1 && firstReports[0].step === undefined && firstEvents.indexOf(firstReports[0]) < firstEvents.indexOf(first!), 'turn-wide usage is booked before turn.end without inventing a model-call step')
  check(translator.promptEnd({ stopReason: 'end_turn', usage: { inputTokens: 10 } }).length === 0, 'a repeated close cannot book prompt usage twice')
  translator.userPrompt('two', '', [])
  translator.update({ sessionUpdate: 'usage_update', used: 8, size: 100, cost: null })
  translator.update({ sessionUpdate: 'usage_update', used: 9, size: 100 })
  const second = end(translator.promptEnd({ stopReason: 'cancelled' }))
  check(second?.cost?.amount === 1.5 && second.usage === undefined, 'missing or null cost retains only the last known cumulative report')
  check(first?.cost?.amount === 1.5, 'later reports do not mutate a prior event')
  translator.userPrompt('three', '', [])
  translator.update({ sessionUpdate: 'usage_update', used: 0, size: 0, cost: { amount: 0, currency: 'EUR' } })
  const zero = end(translator.promptFailed('failed'))
  check(zero?.cost?.amount === 0 && zero.cost.currency === 'EUR' && zero.reason.kind === 'error', 'zero cost and its reported unit survive an error boundary')
  translator.userPrompt('four', '', [])
  translator.update({ sessionUpdate: 'usage_update', used: 3, size: 10, cost: { amount: -0.5, currency: 'credits' } })
  check(end(translator.replayEnd())?.cost?.amount === -0.5, 'finite signed amounts are not clamped beyond the protocol schema')
  const unknown = new AcpTranslator('unknown')
  unknown.userPrompt('unknown', '', [])
  unknown.update({ sessionUpdate: 'usage_update', used: 500, size: 1000 })
  const unknownEvents = unknown.promptEnd({ stopReason: 'end_turn' })
  const unknownEnd = end(unknownEvents)
  check(unknownEnd !== undefined && unknownEnd.cost === undefined && unknownEnd.usage === undefined && reports(unknownEvents).length === 0, 'context occupancy is not fabricated as prompt tokens or cost')

  for (const value of [null, {}, { amount: 1 }, { currency: 'USD' }, { amount: '2', currency: 'USD' }, { amount: Number.POSITIVE_INFINITY, currency: 'USD' }]) {
    const malformed = new AcpTranslator('malformed-cost')
    malformed.userPrompt('m', '', [])
    malformed.update({ sessionUpdate: 'usage_update', cost: value })
    check(end(malformed.replayEnd())?.cost === undefined, 'malformed cost stays unknown: ' + JSON.stringify(value))
  }
  for (const value of [-1, 0.5, Number.MAX_SAFE_INTEGER + 1, Number.POSITIVE_INFINITY, '5', null]) {
    const malformed = new AcpTranslator('malformed-usage')
    malformed.userPrompt('m', '', [])
    const context = malformed.update({ sessionUpdate: 'usage_update', used: value, size: 100 })
    const resultEvents = malformed.promptEnd(JSON.parse(JSON.stringify({ stopReason: 'end_turn', usage: { inputTokens: value, outputTokens: 3 } })))
    const result = end(resultEvents)
    check(context.length === 0 && result?.usage?.input === undefined && result?.usage?.output === 3 && reports(resultEvents).length === 1 && reports(resultEvents)[0]?.usage.input === undefined && reports(resultEvents)[0]?.usage.output === 3, 'invalid counts are omitted individually from both reports: ' + JSON.stringify(value))
  }
  const empty = new AcpTranslator('empty')
  empty.userPrompt('empty', '', [])
  const emptyEvents = empty.promptEnd({ stopReason: 'end_turn', usage: {} })
  check(end(emptyEvents)?.usage === undefined && reports(emptyEvents).length === 0, 'an empty extension does not claim measured usage')
  const context = empty.update({ sessionUpdate: 'usage_update', used: 0, size: -1 })
  check(context[0]?.type === 'context.usage' && context[0].used === 0 && context[0].max === undefined, 'zero occupancy is kept while invalid capacity stays unknown')

  const aggregate = new AcpTranslator('aggregate')
  const events = [
    ...aggregate.userPrompt('aggregate', 'two steps', []),
    ...aggregate.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'before tool' } }),
    ...aggregate.update({ sessionUpdate: 'tool_call', toolCallId: 'read', kind: 'read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'read result' } }] }),
    ...aggregate.update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'after tool' } }),
  ]
  // Field names were observed on agy 1.5.30; these counts are fixture values.
  const agyUsage = { inputTokens: 20, outputTokens: 7, cachedReadTokens: 3, cachedWriteTokens: 0, thoughtTokens: 5, totalTokens: 35 }
  events.push(...aggregate.promptEnd({ stopReason: 'end_turn', usage: agyUsage }))
  const aggregateReports = reports(events)
  check(events.filter(event => event.type === 'step.start').length === 2 && aggregateReports.length === 1 && events.every(event => event.type !== 'assistant.message' || event.usage === undefined), 'a multi-step prompt books its aggregate once, without per-message duplicates')
  assert.deepEqual(aggregateReports[0]?.usage, { input: 20, output: 7, cacheRead: 3, cacheWrite: 0 }); checks += 1
  check(aggregateReports[0]?.step === undefined && events.indexOf(aggregateReports[0]) < events.indexOf(end(events)!), 'the whole-turn aggregate is never assigned to the last inferred step')
  const sequences = events.flatMap(event => 'seq' in event ? [event.seq] : [])
  check(sequences.every((seq, index) => index === 0 || seq > sequences[index - 1]!), 'usage shares the monotonic session sequence with message and tool settlements')
  aggregate.userPrompt('next', '', [])
  const nextReports = reports(aggregate.promptEnd({ stopReason: 'cancelled', usage: { inputTokens: 2, outputTokens: 1 } }))
  check(nextReports.length === 1 && nextReports[0]?.turn === 2 && nextReports[0].seq > aggregateReports[0]!.seq && nextReports[0].usage.input === 2 && nextReports[0].usage.output === 1, 'the next closed turn books only its own counters, including cancellation')
  aggregate.userPrompt('unsupported', '', [])
  const unsupported = aggregate.promptEnd({ stopReason: 'end_turn', usage: JSON.parse('{"thoughtTokens":5,"totalTokens":35}') })
  check(reports(unsupported).length === 0 && end(unsupported)?.usage === undefined, 'thought and total fields alone do not fabricate supported counters')
  return checks
}
