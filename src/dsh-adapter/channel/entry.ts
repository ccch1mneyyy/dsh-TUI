/** Cordis services and native extensions for the shared channel transaction. */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentSession } from '../../agent/session.js'
import { createSessionChannel } from '../../runtime/channel.js'
import { cordisChannelHost } from './cordis-host.js'
import type { ChannelLaunchOptions } from './state.js'

type AttachDshExtensions = typeof import('./extensions.js').attachDshExtensions

/** Direct embedders supply the synchronous extension. The plugin loads it only
 * for a native session, off the first-frame path of a pending startup. */
export function createChannelEntry(attachDshExtensions?: AttachDshExtensions) {
  const preload = async (): Promise<void> => {
    attachDshExtensions ??= (await import('./extensions.js')).attachDshExtensions
  }
  const prepare = async (session: AgentSession): Promise<void> => {
    if (session.capabilities.native.dsh !== undefined) await preload()
  }
  const createChannel = (ctx: Context, initial: AgentSession, options: ChannelLaunchOptions) => {
    const host = cordisChannelHost(ctx, options.settingsService === undefined ? {} : { settings: options.settingsService })
    return createSessionChannel(host, initial, options, {
      prepare,
      attach(core, session) {
        const native = session.capabilities.native.dsh
        if (native === undefined) return false
        if (attachDshExtensions === undefined) throw new Error('dsh-tui: DSH channel extensions were not prepared')
        attachDshExtensions(core, ctx, native, options)
        return true
      },
    })
  }
  return { createChannel, prepare, preload }
}
