import type { SessionPreview } from './backend.js'
import type { AgentEvent } from './events.js'

/** Validate the caller's event budget once, at the catalog boundary. */
export function previewLimit(value = 200): number {
  if (!Number.isInteger(value) || value <= 0) throw new RangeError('Preview limit must be a positive integer')
  return value
}

/** Conversation content, as opposed to metadata, for `hasEarlier`. */
export function conversation(event: AgentEvent): boolean {
  switch (event.type) {
    case 'user.message':
      return event.source !== 'injected' && (event.text.trim() !== '' || (event.images?.length ?? 0) > 0
        || event.blocks.some(block => block.type === 'image' || block.type === 'localImage'))
    case 'assistant.message':
      return event.parentCallId === undefined && event.canonical && ((event.images?.length ?? 0) > 0
        || event.blocks.some(block => (block.text?.trim() ?? '') !== '' || block.type === 'image'))
    case 'tool.call':
    case 'tool.result':
      return event.parentCallId === undefined
    default:
      return false
  }
}

/** Window an already normalized mainline replay without changing identities.
 * Rewind to existing turn starts and across every intersecting call/result
 * interval. The backward scan is linear: once it passes a call, a later cut
 * can only move to that call's left, so no second scan is needed. */
export function sessionPreview(events: readonly AgentEvent[], limit: number, hasEarlier: boolean): SessionPreview {
  if (events.length === 0) return { events, hasEarlier }
  const starts: number[] = []
  const results = new Map<string, number>()
  const key = (event: { readonly parentCallId?: string; readonly callId: string }): string => JSON.stringify([event.parentCallId ?? null, event.callId])
  let start = 0
  for (let i = 0; i < events.length; i += 1) {
    const event = events[i]!
    if (event.type === 'turn.start') start = i
    starts.push(start)
    if (event.type === 'tool.result') results.set(key(event), i)
  }
  let cut = starts[Math.max(0, events.length - limit)]!
  for (let i = cut - 1; i >= 0; i -= 1) {
    const event = events[i]!
    if (i < cut && event.type === 'tool.call' && (results.get(key(event)) ?? -1) >= cut) cut = starts[i]!
  }
  return { events: events.slice(cut), hasEarlier: hasEarlier || events.slice(0, cut).some(conversation) }
}
