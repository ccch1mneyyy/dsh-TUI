/**
 * Release live Session holders when the host's workspace lifecycle stops
 * Sessions (`workspace/session-stop`). The Workspace registry dispatches this
 * before archival with `stopActivity` and before every permanent deletion,
 * waiting up to `deleteReleaseTimeoutMs` for listeners to release their live
 * Agents so the registry can take the write locks.
 *
 * The TUI owns handles for its attached Session and every parked background
 * Session. Only those targets are touched: unrelated Sessions and another
 * process's claims stay untouched. Both payload shapes are accepted —
 * `{ sessionIds }` (0.4.0+) and the retired `{ sessionId }` — so old hosts
 * keep working through the same listener.
 *
 * @module
 */
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { releaseMount } from '../../sessionMounts.js'

/** The subset of the foreground binding the stop handler needs. */
export interface ForegroundSessionHolder {
  /** The bound Session id. */
  readonly sessionId: string
  /** The bound Agent id (usually the Session id). */
  readonly agentId?: string
  readonly agent: Agent
  /** The handle whose disposal closes the write lock, when this process owns it. */
  readonly handle: AgentHandle | undefined
}

/** The process-local holders a `workspace/session-stop` dispatch may release. */
export interface WorkspaceSessionStopHoldings {
  /** The attached Session, when the channel currently holds one. */
  foreground(): ForegroundSessionHolder | undefined
  /** Parked background Session handles, keyed by Session id. */
  readonly backgroundHandles: Map<string, AgentHandle>
  /** Optional roster lookup for a target whose handle this process does not own. */
  agentOf?(sessionId: string): Agent | undefined
  /** Optional warn sink; defaults to the composition logger. */
  warn?(message: string): void
  /** Optional cross-process mount release; defaults to this module's ledger. */
  releaseMount?(sessionId: string): void
}

/** A target Session id set, from either event payload shape. */
export function workspaceSessionStopIds(request: unknown): readonly string[] {
  if (typeof request !== 'object' || request === null) return []
  const candidate = request as { readonly sessionIds?: unknown; readonly sessionId?: unknown }
  if (Array.isArray(candidate.sessionIds)) {
    return candidate.sessionIds.filter((id): id is string => typeof id === 'string' && id !== '')
  }
  if (typeof candidate.sessionId === 'string' && candidate.sessionId !== '') return [candidate.sessionId]
  return []
}

/** Cancel one target's active work; failure is contained so disposal still runs. */
function cancelHeldAgent(agent: Agent, warn: (message: string) => void): void {
  try {
    if (agent.status === 'running') (agent as { cancel?: (cause: unknown) => void }).cancel?.({ kind: 'user' })
  } catch (error) {
    warn(`dsh-tui: cancelling a stopped session failed: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Stop and release every target Session this process holds a handle for.
 * Cancels all matched Agents first so their handles can drain within the
 * registry's release timeout, disposes those handles, then gives back only
 * this process's mount claims for the handles that actually closed.
 */
export async function handleWorkspaceSessionStop(
  request: unknown,
  holdings: WorkspaceSessionStopHoldings,
): Promise<void> {
  const targets = new Set(workspaceSessionStopIds(request))
  if (targets.size === 0) return
  const warn = holdings.warn ?? (() => undefined)
  const release = holdings.releaseMount ?? releaseMount

  type Held = {
    readonly sessionId: string
    readonly agent: Agent
    readonly handle: AgentHandle
  }
  const held: Held[] = []
  const seenHandles = new Set<AgentHandle>()
  const matchedAgents = new Set<Agent>()
  const matches = (...ids: readonly unknown[]): boolean => ids.some(id => typeof id === 'string' && targets.has(id))
  const addHeld = (handle: AgentHandle): void => {
    const sessionId = String(handle.agent.session.id)
    matchedAgents.add(handle.agent)
    if (seenHandles.has(handle)) return
    seenHandles.add(handle)
    held.push({ sessionId, agent: handle.agent, handle })
  }

  const foreground = holdings.foreground()
  if (foreground !== undefined && matches(foreground.sessionId, foreground.agentId, foreground.agent.id, foreground.agent.session.id)) {
    matchedAgents.add(foreground.agent)
    if (foreground.handle !== undefined) addHeld(foreground.handle)
  }
  for (const [key, handle] of [...holdings.backgroundHandles]) {
    if (matches(key, handle.agent.id, handle.agent.session.id)) addHeld(handle)
  }

  // Cancel matched work before disposal so each handle's teardown does not
  // wait on a model/tool call. Targets we hold no handle for (another owner
  // in this process) still get their running turn cancelled; their owner
  // stays responsible for closing the write handle.
  for (const agent of matchedAgents) cancelHeldAgent(agent, warn)
  for (const sessionId of targets) {
    const agent = holdings.agentOf?.(sessionId)
    if (agent === undefined || matchedAgents.has(agent)) continue
    matchedAgents.add(agent)
    cancelHeldAgent(agent, warn)
  }

  // Drop background ledger entries for the exact handles being closed, before
  // awaiting disposal, so a concurrent roster read cannot re-adopt them.
  const removedBackground: Array<{ readonly key: string; readonly handle: AgentHandle }> = []
  for (const [key, handle] of [...holdings.backgroundHandles]) {
    if (!seenHandles.has(handle)) continue
    holdings.backgroundHandles.delete(key)
    removedBackground.push({ key, handle })
  }

  await Promise.all(held.map(async (entry) => {
    try {
      await entry.handle.dispose()
      // Only a closed handle frees the write lock; a failed disposal keeps the
      // claim so another process cannot mount a Session still being written.
      release(entry.sessionId)
    } catch (error) {
      warn(`dsh-tui: releasing session ${entry.sessionId} failed: ${error instanceof Error ? error.message : String(error)}`)
      // A handle that failed to close stays parked so a retry or the Channel's
      // teardown can find it again; the mount claim stays held as well.
      for (const removed of removedBackground) {
        if (removed.handle === entry.handle && !holdings.backgroundHandles.has(removed.key)) {
          holdings.backgroundHandles.set(removed.key, removed.handle)
        }
      }
    }
  }))
}

/**
 * Register the lifecycle listener for one Channel's lifetime.
 * @param ctx - Host context carrying the workspace events.
 * @param holdings - The Channel's foreground/background handle ledger.
 * @returns Disposer for the registered listener.
 */
export function registerWorkspaceSessionStop(
  ctx: Context,
  holdings: WorkspaceSessionStopHoldings,
): () => void {
  const listener = (request: unknown): Promise<void> => handleWorkspaceSessionStop(request, holdings)
  return ctx.on('workspace/session-stop' as never, listener as never)
}
