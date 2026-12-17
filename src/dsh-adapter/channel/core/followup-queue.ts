/**
 * Bounded channel-side FIFO follow-up queue for backends that accept only one
 * prompt at a time (`AgentSession.inputConcurrency === 'serial'`, e.g. ACP).
 *
 * Concurrent backends (DSH / Claude / Codex) never touch this queue: they keep
 * their native mid-turn steer / backend inbox semantics unchanged.
 *
 * Core-only module: zero `@deepseek-ai/*` or backend imports (`verify:boundary`).
 */
import type { AgentInput, AgentSession } from '../../../agent/session.js'

/** Submit response shape mirrored from `AgentSession['submit']`. */
export type SerialSubmitResult = Awaited<ReturnType<AgentSession['submit']>>

/** Upper bound on queued follow-ups held in memory per session. */
export const MAX_QUEUED = 20

/** One pre-expanded follow-up waiting for the active turn to finish. */
export interface QueuedFollowup<TOrigin = unknown> {
  readonly id: string
  readonly input: AgentInput
  readonly origin: TOrigin
}

/** Result of attempting to append a follow-up to the serial queue. */
export type SerialEnqueueResult =
  | { readonly ok: true; readonly size: number }
  | { readonly ok: false; readonly reason: 'queue-full'; readonly max: number }

/** Outcome of draining the head entry onto an idle serial session. */
export type SerialDrainResult<TOrigin = unknown> =
  | { readonly kind: 'empty' }
  | { readonly kind: 'busy' }
  | { readonly kind: 'stale'; readonly entry: QueuedFollowup<TOrigin> }
  | { readonly kind: 'submitted'; readonly entry: QueuedFollowup<TOrigin>; readonly result: SerialSubmitResult }
  | { readonly kind: 'error'; readonly entry: QueuedFollowup<TOrigin>; readonly error: unknown }

export interface SerialFollowupQueue<TOrigin = unknown> {
  /** Number of queued entries waiting to be submitted. */
  readonly size: number
  /** True while an entry popped from the queue is mid-`session.submit()`. */
  readonly draining: boolean
  enqueue(entry: QueuedFollowup<TOrigin>): SerialEnqueueResult
  has(id: string): boolean
  remove(id: string): QueuedFollowup<TOrigin> | undefined
  takeAll(only?: ReadonlySet<string>): QueuedFollowup<TOrigin>[]
  drainNext(
    session: Pick<AgentSession, 'status' | 'submit'>,
    options?: { readonly isCurrent?: (entry: QueuedFollowup<TOrigin>) => boolean },
  ): Promise<SerialDrainResult<TOrigin>>
  clear(): number
}

/** Create one bounded FIFO queue for serial-concurrency sessions. */
export function createSerialFollowupQueue<TOrigin = unknown>(
  maxQueued = MAX_QUEUED,
): SerialFollowupQueue<TOrigin> {
  const limit = Math.max(1, Math.floor(maxQueued))
  const items: QueuedFollowup<TOrigin>[] = []
  let draining = false

  return {
    get size(): number {
      return items.length
    },
    get draining(): boolean {
      return draining
    },
    enqueue(entry: QueuedFollowup<TOrigin>): SerialEnqueueResult {
      if (items.length >= limit) {
        return { ok: false, reason: 'queue-full', max: limit }
      }
      items.push(entry)
      return { ok: true, size: items.length }
    },
    has(id: string): boolean {
      return items.some(entry => entry.id === id)
    },
    remove(id: string): QueuedFollowup<TOrigin> | undefined {
      const index = items.findIndex(entry => entry.id === id)
      if (index === -1) return undefined
      return items.splice(index, 1)[0]
    },
    takeAll(only?: ReadonlySet<string>): QueuedFollowup<TOrigin>[] {
      if (only === undefined) return items.splice(0, items.length)
      const taken: QueuedFollowup<TOrigin>[] = []
      let write = 0
      for (let read = 0; read < items.length; read += 1) {
        const entry = items[read]!
        if (only.has(entry.id)) taken.push(entry)
        else items[write++] = entry
      }
      items.length = write
      return taken
    },
    async drainNext(session, options): Promise<SerialDrainResult<TOrigin>> {
      if (draining || session.status !== 'idle') return { kind: 'busy' }
      const entry = items.shift()
      if (entry === undefined) return { kind: 'empty' }
      if (options?.isCurrent !== undefined && !options.isCurrent(entry)) {
        return { kind: 'stale', entry }
      }
      draining = true
      try {
        const result = await session.submit(entry.input, 'followup')
        return { kind: 'submitted', entry, result }
      } catch (error: unknown) {
        return { kind: 'error', entry, error }
      } finally {
        draining = false
      }
    },
    clear(): number {
      const count = items.length
      items.length = 0
      return count
    },
  }
}
