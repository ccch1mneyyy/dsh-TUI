/** Publish the raw channel to the Kernel, but dispatch through its UI lease. */
import type { Context } from '@deepseek-ai/cordis'
import { registerTuiChannel } from '../../adapter/channel/host-registry.js'
import { shadowPolicyAllowed } from '../../adapter/kernel/runtime.js'
import { adapterRuntimeFor } from '../../adapter/kernel/runtime-context.js'
import { mountChannelUi } from '../channel-ui.js'
import { compositionRoot } from '../host-access.js'
import { bindChannelCommands } from './commands.js'
import type { ChannelState } from './types.js'

export function mountChannel(ctx: Context, rawChannel: ChannelState) {
  const { mode } = adapterRuntimeFor(ctx)
  // The plugin-host row can arrive after the first paint.
  const host = () => ctx.get('tuiPluginHost')
  let ui!: ReturnType<typeof mountChannelUi>
  ctx.effect(() => {
    // The Kernel looks up the root; the activating row owns this registration.
    const unregister = registerTuiChannel(compositionRoot(ctx), rawChannel)
    try {
      ui = mountChannelUi(ctx, rawChannel, host(), mode, host)
    } catch (error) {
      unregister()
      throw error
    }
    return () => {
      try { ui.dispose() } finally { unregister() }
    }
  }, 'dsh-tui channel mount')
  bindChannelCommands(rawChannel, ui.channel)
  return { channel: ui.channel, own: ui.own, shadow: !shadowPolicyAllowed('mutate', mode) }
}
