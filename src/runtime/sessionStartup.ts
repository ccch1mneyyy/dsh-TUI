/** A deferred session has one owner before the channel starts, and one after. */
import type { AgentEvent } from '../agent/events.js'
import type { AgentSession } from '../agent/session.js'
import { createStartingSession } from '../agent/starting-session.js'
import { logForDebugging } from '../utils/debug.js'

/** The settled startup open (`ChannelLaunchOptions.startup`). */
export interface ChannelStartup {
  readonly session: AgentSession
  readonly history: readonly AgentEvent[]
  readonly route?: { readonly provider: string; readonly model: string }
  readonly agentPreset?: string
}

function discard({ session }: ChannelStartup): void {
  void session.dispose().catch((error: unknown) => {
    logForDebugging(`dsh-tui: startup session dispose failed (${error instanceof Error ? error.message : String(error)})`)
  })
}

/** The channel mounts on the placeholder and adopts the result in place. */
export function createSessionStartup(backendId: string, cwd: string) {
  const { promise, resolve, reject } = Promise.withResolvers<ChannelStartup>()
  // An open can fail before the channel has installed its rejection handler.
  void promise.catch(() => undefined)
  let settled = false
  let handedOff = false
  return {
    session: createStartingSession(backendId, cwd),
    promise,
    resolve(opened: ChannelStartup): boolean {
      // Composition can fail while an opener is still preparing the session.
      if (settled) {
        discard(opened)
        return false
      }
      settled = true
      resolve(opened)
      return true
    },
    reject(error: unknown): boolean {
      if (settled) return false
      settled = true
      reject(error)
      return true
    },
    handoff(): void { handedOff = true },
    dispose(): void {
      // After handoff the channel binding also owns late opens and /new races.
      if (!handedOff) void promise.then(discard, () => undefined)
    },
  }
}
