/**
 * The ChannelHost a Cordis plugin context provides. Root-keyed registries
 * (adapter runtime, decision gate and handlers, local settings sections) stay
 * keyed on the Cordis root, so the extensions row that also installs the gate
 * meets the channel on one registry.
 */
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { adapterRuntimeFor } from '../../adapter/kernel/runtime-context.js'
import { readGrantStore } from '../../adapter/standard/grants.js'
import { getHostCommandTrees, type TuiCommandTreeRuntime } from '../command-trees.js'
import { installDecisionGuard, markDecisionDispatchTopology } from '../decision-guard.js'
import { dispatchTuiDecision, dispatchTuiNotification } from '../extension-events.js'
import { getHostGrantStore } from '../host-grants.js'
import { getHostRenderers, type TuiRendererRuntime } from '../renderers.js'
import { getHostSceneRuntime, type TuiSceneRuntime } from '../scenes.js'
import { getLocalSettingsSectionsHost, getHostSettingsSections, type TuiSettingsSectionsRuntime } from '../settings-sections.js'
import { getHostThemes, type TuiThemeRuntime } from '../themes.js'
import { createLocalWorkspaceRuntime, getHostWorkspaceRuntime, type TuiWorkspaceRuntime } from '../workspaces.js'
import type { ChannelHost, CoreHost, ServiceLookup } from './channel-host.js'
import { createSettingsHosts } from './settings-host.js'

/**
 * @param services - Services served in place of the context's own (the
 *   TUI's file-backed `settings`, ../tui-settings.ts).
 */
export function cordisChannelHost(ctx: Context, services: Readonly<Record<string, unknown>> = {}): ChannelHost {
  const withEffect = ctx as Context & {
    effect?: (setup: () => () => void, label?: string) => void
  }
  const get = (name: string): unknown => Object.hasOwn(services, name) ? services[name] : ctx.get(name as never)
  return {
    get,
    // Read per use.
    get logger() { return ctx.logger },
    resolveServices: () => cordisChannelServices(ctx, get),
    createSettingsHosts: assertActive => createSettingsHosts({ get }, assertActive),
    createUserMessage,
    // Bare embedders (scripts) mount without the effect capability.
    ...(withEffect.effect === undefined ? {} : {
      effect: (setup, label) => { withEffect.effect?.call(ctx, setup, label) },
    }),
    onAgentPreStep: listener => ctx.on('agent/pre-step', listener as never),
    dispatchDecision: (name, payload, normalize) => dispatchTuiDecision(ctx, name, payload, normalize),
    dispatchNotification: (name, payload) => dispatchTuiNotification(ctx, name, payload),
    installDecisionGuard: grants => { installDecisionGuard(ctx, grants) },
    markDecisionDispatchTopology: () => markDecisionDispatchTopology(ctx),
    // Cordis announces every service change on the root; bare embedders
    // (scripts) without `on` hear nothing.
    ...(typeof (ctx as { on?: unknown }).on !== 'function' ? {} : {
      watchServices: listener => ctx.on('internal/service' as never, ((name: unknown) => {
        if (typeof name === 'string') listener(name)
      }) as never),
    }),
  }
}

/** Keep service lookups live: a profile row can mount after the screen. */
function cordisChannelServices(ctx: Context, get: ServiceLookup['get']): CoreHost {
  const adapterRuntime = adapterRuntimeFor(ctx)
  const fallbackGrantStore = readGrantStore(undefined, undefined, adapterRuntime)
  const currentGrantStore = () => getHostGrantStore(get('tuiPluginHost')) ?? fallbackGrantStore
  // Workspace registry runtime (optional service, issue #183): mounted by
  // the bundle patch's dsh-tui-workspaces row; absent the row (stale patch
  // or a bare embedder), degrade to the local-only runtime (one per channel).
  let localWorkspaces: ReturnType<typeof createLocalWorkspaceRuntime> | undefined
  return {
    adapterRuntime,
    get themeHost() { return getHostThemes(get('tuiThemes') as TuiThemeRuntime | undefined) },
    get workspaceService() {
      return getHostWorkspaceRuntime(get('tuiWorkspaces') as TuiWorkspaceRuntime | undefined)
        ?? (localWorkspaces ??= createLocalWorkspaceRuntime())
    },
    get commandTrees() { return getHostCommandTrees(get('tuiCommandTrees') as TuiCommandTreeRuntime | undefined) },
    // Plugin scene runtime (optional, dsh-tui-scenes row): absent the row,
    // `pluginScene` simply stays undefined.
    get sceneRuntime() { return getHostSceneRuntime(get('tuiScenes') as TuiSceneRuntime | undefined) },
    // Falls back to the in-package local host when the composition's
    // service row is unavailable (issue #557).
    get settingsSectionsRuntime() {
      return getHostSettingsSections(get('tuiSettingsSections') as TuiSettingsSectionsRuntime | undefined)
        ?? getLocalSettingsSectionsHost(ctx)
    },
    // Custom-entry text renderers (optional, dsh-tui-extensions row): absent
    // the row, unknown plugin event types stay invisible in the transcript.
    get rendererRuntime() { return getHostRenderers(get('tuiRenderers') as TuiRendererRuntime | undefined) },
    currentGrantStore,
  }
}
