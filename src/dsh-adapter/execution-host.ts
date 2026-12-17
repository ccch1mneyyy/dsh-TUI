/**
 * The execution host of the session on screen: DSH's `workingDirectoryHost`
 * session projection (`dsh-working-directory`), filled by the optional
 * exec-host bundle when a session's tool calls move to a non-local host.
 * `null` on the wire = the local host, which the channel reads as absent.
 *
 * The producer is never imported; the value is narrowed locally.
 *
 * @module
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ExecutionHost } from '../adapter/ports/channel-view.js'
import { attachSessionProjection, createSessionProjectionStore, type SessionProjectionStore } from './session-projection-store.js'

/** The projection key `dsh-working-directory` publishes the host under. */
export const EXECUTION_HOST_PROJECTION_KEY = 'workingDirectoryHost'

/**
 * Narrow one `workingDirectoryHost` value; `null` (local) and junk read as none.
 * @param value - the raw wire value.
 * @returns the host, or `undefined`.
 */
export function asExecutionHost(value: unknown): ExecutionHost | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const { id, cwd } = value as { id?: unknown; cwd?: unknown }
  return typeof id === 'string' && id !== '' && typeof cwd === 'string' ? { id, cwd } : undefined
}

/** What the channel reads: the execution host of one session. */
export interface ExecutionHostSource {
  /** The host of `sessionId`, when it is the session last seeded. */
  hostOf(sessionId: string): ExecutionHost | undefined
  subscribe(listener: () => void): () => void
  seed(session: unknown): void
}

/**
 * Create the composition root's execution-host source and wire it to the host.
 * @param ctx - Host context of the composition root.
 * @returns the source the channel reads.
 */
export function createExecutionHostStore(ctx: Context): SessionProjectionStore<ExecutionHost> & ExecutionHostSource {
  const store = createSessionProjectionStore<ExecutionHost>({
    key: EXECUTION_HOST_PROJECTION_KEY,
    narrow: asExecutionHost,
    warn: message => { ctx.logger.warn(message) },
  })
  attachSessionProjection(ctx, EXECUTION_HOST_PROJECTION_KEY, store as SessionProjectionStore<unknown>)
  // Disabling the exec-host bundle unregisters the projection without a
  // change event: read the bound session again on every applied profile
  // write, or the Info panel keeps naming a host nothing routes to.
  ctx.on('plugin-manager/changed', () => { store.reseed() })
  return Object.assign(store, {
    hostOf: (sessionId: string) => (store.boundId === sessionId ? store.read() : undefined),
  })
}
