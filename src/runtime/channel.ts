/** The channel lifetime starts before the first subscription, not at first paint. */
import type { AgentSession } from '../agent/session.js'
import type { ChannelHost } from '../dsh-adapter/channel/channel-host.js'
import { createCoreChannel, type CoreChannel } from '../dsh-adapter/channel/core/compose.js'
import { createChannelOwner } from '../dsh-adapter/channel/owner.js'
import { attachSessionWorkingActivity } from '../dsh-adapter/channel/session-activity.js'
import type { ChannelLaunchOptions } from '../dsh-adapter/channel/state.js'
import type { ChannelState } from '../dsh-adapter/channel/types.js'

interface SessionExtension {
  /** The first real session can arrive from startup or from /new. */
  prepare?(session: AgentSession): Promise<void>
  /** Claim the session synchronously, before its first bind. */
  attach(core: CoreChannel, session: AgentSession): boolean
}

export function createSessionChannel(
  host: ChannelHost,
  initial: AgentSession,
  options: ChannelLaunchOptions,
  extension?: SessionExtension,
): ChannelState {
  const owner = createChannelOwner()
  try {
    const core = createCoreChannel(host, initial, options, owner)
    if (!extension?.attach(core, initial)) {
      if (options.startup !== undefined && extension !== undefined) {
        core.extendOnAdopt(session => { extension.attach(core, session) }, extension.prepare)
      }
      // A placeholder has no working line yet. The first adoption can replace
      // this binding hook with its own projection before any events arrive.
      if (initial.capabilities.workingActivity !== undefined || options.startup !== undefined) {
        attachSessionWorkingActivity(core, options)
      }
    }
    return core.start()
  } catch (error) {
    try { owner.dispose() } catch { /* cleanup must not mask the construction error */ }
    throw error
  }
}
