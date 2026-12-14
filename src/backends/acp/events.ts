/** Keep synchronous observer actions behind the batch that triggered them. */
import type { AgentEvent, AgentEventMeta } from '../../agent/events.js'

type Listener = (events: readonly AgentEvent[], meta: AgentEventMeta) => void

export function createAcpEventEmitter(listeners: ReadonlySet<Listener>) {
  const pending: { events: readonly AgentEvent[]; meta: AgentEventMeta; listeners: readonly Listener[] }[] = []
  let delivering = false
  return (events: readonly AgentEvent[], meta: AgentEventMeta = { replay: false, wake: 'sync' }): void => {
    if (events.length === 0) return
    // A synchronous dispose may clear subscriptions before this batch drains.
    pending.push({ events, meta, listeners: [...listeners] })
    if (delivering) return
    delivering = true
    try {
      for (let index = 0; index < pending.length; index++) {
        const batch = pending[index]!
        for (const listener of batch.listeners) listener(batch.events, batch.meta)
      }
    } finally {
      pending.length = 0
      delivering = false
    }
  }
}
