import type { SessionSummary } from '../../adapter/ports/channel-session.js'
import type { ChannelActionDelegates } from './action-readiness.js'
import type { ChannelOwner } from './owner.js'

type ListSessions = ChannelActionDelegates['listSessions']
type Listener = { enriched?: Parameters<ListSessions>[0]; partial?: Parameters<ListSessions>[1] }

/** Bound mutation retries for one logical listing, avoiding invalidation storms. */
const MAX_MUTATION_RETRIES = 2

/** Share a pending background read with the browser, including progress that
 * arrived before it opened. Completed reads still refresh on the next open. */
export function createSessionListing(deps: {
  owner: Pick<ChannelOwner, 'own'>
  capture(): () => boolean
  /** Retry a scan interrupted by a mutation while its fence still holds. */
  retryInvalidated?: boolean
  read(current: () => boolean, onEnriched: NonNullable<Listener['enriched']>, onPartial: NonNullable<Listener['partial']>): ReturnType<ListSessions>
}) {
  interface Flight {
    fence(): boolean
    resolve(rows: readonly SessionSummary[]): void
    reject(error: unknown): void
    promise: ReturnType<ListSessions>
    rows?: readonly SessionSummary[]
    listeners: Set<Listener>
    retries: number
    settled: boolean
  }
  let active: Flight | undefined
  let generation = 0
  const retryInvalidated = deps.retryInvalidated === true
  const invalidate = (): void => {
    ++generation
    if (active === undefined) return
    if (retryInvalidated && active.fence()) {
      // Keep waiting callers on a pending flight so their scan can retry;
      // never surface partial rows from the invalidated attempt meanwhile.
      active.rows = undefined
      return
    }
    active.listeners.clear()
    active = undefined
  }
  deps.owner.own(invalidate)

  const settle = (flight: Flight, rows: readonly SessionSummary[]): void => {
    if (flight.settled) return
    flight.settled = true
    if (active === flight) active = undefined
    flight.resolve(rows)
  }

  const startAttempt = (flight: Flight, ignoreInvalidation: boolean): void => {
    let attemptVersion = generation
    let bypassInvalidation = ignoreInvalidation
    const current = () => flight.fence() && (bypassInvalidation || attemptVersion === generation)
    const closeInvalidationBypass = (): void => {
      // Bound the final retry's bypass to this attempt: once it settles, any
      // later invalidate() must fence off its late recovery callbacks.
      attemptVersion = generation
      bypassInvalidation = false
    }
    flight.rows = undefined
    let pending: ReturnType<ListSessions>
    try {
      pending = current()
        ? deps.read(current, enriched => {
            if (!current()) return
            flight.rows = flight.rows?.map(row => row.id === enriched.id ? enriched : row)
            for (const listener of flight.listeners) listener.enriched?.(enriched)
          }, rows => {
            if (!current()) return
            flight.rows = rows
            for (const listener of flight.listeners) listener.partial?.(rows)
          })
        : Promise.resolve([])
    } catch (error) {
      pending = Promise.reject(error)
    }
    pending.then(rows => {
      if (flight.settled) return
      if (current()) {
        closeInvalidationBypass()
        settle(flight, rows)
        return
      }
      if (retryInvalidated && flight.fence() && flight.retries < MAX_MUTATION_RETRIES) {
        flight.retries += 1
        // The last retry ignores further mutation generations so an
        // invalidation burst cannot turn a live caller's listing into [].
        startAttempt(flight, flight.retries === MAX_MUTATION_RETRIES)
        return
      }
      closeInvalidationBypass()
      settle(flight, [])
    }, error => {
      if (flight.settled) return
      closeInvalidationBypass()
      flight.settled = true
      if (active === flight) active = undefined
      flight.reject(error)
    })
  }

  const listSessions: ListSessions = async (onEnriched, onPartial) => {
    let isNew = false
    let flight = active
    if (flight === undefined || flight.settled || !flight.fence()) {
      invalidate()
      isNew = true
      let resolve!: (rows: readonly SessionSummary[]) => void
      let reject!: (error: unknown) => void
      flight = {
        fence: deps.capture(),
        listeners: new Set(),
        promise: new Promise<readonly SessionSummary[]>((yes, no) => { resolve = yes; reject = no }),
        resolve,
        reject,
        retries: 0,
        settled: false,
      }
      active = flight
    }
    const target = flight
    // Install the caller's listener before starting `deps.read` so even a
    // synchronous provider publishes progress to the first subscriber, while
    // kicking off the underlying enumeration synchronously on the same turn.
    target.listeners.add({ enriched: onEnriched, partial: onPartial })
    if (isNew) {
      startAttempt(target, false)
    } else if (target.rows !== undefined) {
      onPartial?.(target.rows)
    }
    return target.promise
  }
  return { listSessions, invalidate }
}
