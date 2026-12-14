import assert from 'node:assert/strict'
import type { AgentEvent } from '../../src/agent/events.js'
import { AcpTranslator } from '../../src/backends/acp/translate.js'

export function verifyAcpUsage(): number {
  let checks = 0
  const check = (value: unknown, label: string): void => { assert.ok(value, label); checks += 1 }
  const end = (events: AgentEvent[]) => events.find((event): event is Extract<AgentEvent, { type: 'turn.end' }> => event.type === 'turn.end')
  const translator = new AcpTranslator('usage')
  check(translator.update({ sessionUpdate: 'usage_update', used: 0, size: 100, cost: { amount: 1, currency: 'credits' } }).every(e => e.type === 'context.usage'), 'idle usage does not fabricate a turn')
  translator.userPrompt('one', '', [])
  translator.update({ sessionUpdate: 'usage_update', used: 10, size: 100, cost: { amount: 1.5, currency: 'credits' } })
  translator.update({ sessionUpdate: 'usage_update', used: 20, size: 100, cost: { amount: 1.5, currency: 'credits' } })
  const first = end(translator.promptEnd({ stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 0, cachedReadTokens: 4 } }))
  check(first?.cost?.amount === 1.5 && first.cost.currency === 'credits' && first.cost.source === 'backend', 'cumulative cost replaces repeated reports rather than summing them')
  check(first?.usage?.input === 10 && first.usage.output === 0 && first.usage.cacheRead === 4 && first.usage.cacheWrite === undefined, 'zero and unknown prompt counts remain distinct')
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
  const unknownEnd = end(unknown.promptEnd({ stopReason: 'end_turn' }))
  check(unknownEnd !== undefined && unknownEnd.cost === undefined && unknownEnd.usage === undefined, 'context occupancy is not fabricated as prompt tokens or cost')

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
    const result = end(malformed.promptEnd(JSON.parse(JSON.stringify({ stopReason: 'end_turn', usage: { inputTokens: value, outputTokens: 3 } }))))
    check(context.length === 0 && result?.usage?.input === undefined && result?.usage?.output === 3, 'invalid counts are omitted individually: ' + JSON.stringify(value))
  }
  const empty = new AcpTranslator('empty')
  empty.userPrompt('empty', '', [])
  check(end(empty.promptEnd({ stopReason: 'end_turn', usage: {} }))?.usage === undefined, 'an empty extension does not claim measured usage')
  const context = empty.update({ sessionUpdate: 'usage_update', used: 0, size: -1 })
  check(context[0]?.type === 'context.usage' && context[0].used === 0 && context[0].max === undefined, 'zero occupancy is kept while invalid capacity stays unknown')
  return checks
}
