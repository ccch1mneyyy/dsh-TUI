/** Build launch options without snapshotting the profile that arrives after first paint. */
import { readActivityFrames } from '../activityPrefs.js'
import { DEFAULT_PRESET } from '../components/activityFrames.js'
import type { openBackendStartup } from '../dsh-adapter/backends.js'
import type { ChannelLaunchOptions } from '../dsh-adapter/channel/state.js'
import type { ModelRoute } from '../modelRoute.js'

type SessionConfig = Partial<ModelRoute> & Pick<ChannelLaunchOptions, 'effort' | 'modes' | 'upstreamRetry'> & { preset?: string }

/** Updated by the host on initial attachment and when the profile row reloads. */
export interface ChannelRowFacts {
  route?: Readonly<ModelRoute>
  config?: SessionConfig
}

type LaunchConfig = SessionConfig & { lang?: string } & Pick<ChannelLaunchOptions,
  'activity' | 'activityFrames' | 'contextBar' | 'diffLayout' | 'thinkingFold' | 'jobGroupFold' |
  'toolBackground' | 'scrollGutter' | 'pageMargin' | 'foldTerminalCommand' | 'turnUsageRow' |
  'promptSessionLabel' | 'expandEditor' | 'smoothStreaming' | 'statusBar' | 'whaleGirl' | 'splashFont' | 'brand'>

interface LaunchInput extends Pick<ChannelLaunchOptions,
  'startup' | 'agentPreset' | 'settingsNs' | 'settingsService' | 'onTaskComplete' | 'interaction' |
  'backendLabel' | 'openSession' | 'seedActivity' | 'publishActivity' | 'clearActivity' | 'contextPressure' |
  'seedContextOccupancy' | 'team' | 'seedTeam' | 'timeline' | 'executionHost'> {
  config: LaunchConfig
  route: ModelRoute
  cwd: string
  rowFacts: ChannelRowFacts
  backend?: Pick<Awaited<ReturnType<typeof openBackendStartup>>,
    'session' | 'label' | 'backendId' | 'open' | 'catalog' | 'sessionPrefs' | 'initialHistory' | 'resumeCommand'>
}

export function createChannelLaunch({ config, route, cwd, rowFacts, backend, ...ports }: LaunchInput): ChannelLaunchOptions {
  // An attached row replaces all pins, even ones it leaves unset. Falling
  // back per key would silently restore the launcher's defaults on reload.
  const pins = () => rowFacts.config ?? config
  return {
    ...ports,
    ...(backend === undefined ? {} : {
      backendLabel: backend.label,
      openSession: backend.open,
      sessionCatalog: backend.catalog,
      sessionPrefs: backend.sessionPrefs,
      initialHistory: backend.initialHistory,
      resumeCommand: backend.resumeCommand,
    }),
    // A resumed session owns its recorded directory. Until the first turn
    // reports a model, the status line names the backend that opened it.
    cwd: backend?.session.cwd ?? cwd,
    get model() { return rowFacts.route?.model ?? backend?.label ?? route.model },
    get provider() { return rowFacts.route?.provider ?? backend?.backendId ?? route.provider },
    get configuredModel() { return pins().model },
    get configuredProvider() { return pins().provider },
    get configuredPreset() { return pins().preset },
    get effort() { return pins().effort },
    get modes() { return pins().modes },
    get upstreamRetry() { return pins().upstreamRetry },
    // Only display seeds are fixed at first paint. Keep the raw choices for
    // /reload separate from the resolved preferences the first frame uses.
    configuredLang: config.lang,
    configuredActivityFrames: config.activityFrames,
    activityFrames: config.activityFrames ?? readActivityFrames() ?? DEFAULT_PRESET,
    activity: config.activity,
    contextBar: config.contextBar,
    diffLayout: config.diffLayout,
    thinkingFold: config.thinkingFold,
    jobGroupFold: config.jobGroupFold,
    toolBackground: config.toolBackground,
    scrollGutter: config.scrollGutter,
    pageMargin: config.pageMargin,
    foldTerminalCommand: config.foldTerminalCommand,
    turnUsageRow: config.turnUsageRow,
    promptSessionLabel: config.promptSessionLabel,
    expandEditor: config.expandEditor,
    smoothStreaming: config.smoothStreaming,
    statusBar: config.statusBar,
    whaleGirl: config.whaleGirl,
    splashFont: config.splashFont,
    brand: config.brand,
  }
}
