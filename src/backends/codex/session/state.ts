/** Dependencies and start-up facts of one Codex session (a thread). */
import type { BackendLocale, HostMcpServer, OpenTarget } from '../../../agent/backend.js'
import type { CodexAuthRuntime } from '../auth/external-tokens.js'
import type { CodexChannelsRuntime } from '../channels.js'
import type { Rec } from '../narrow.js'
import type { CodexModeId } from '../modes.js'
import type { CodexPrefs } from '../prefs.js'
import type { RpcClock } from '../rpc/client.js'
import type { CodexExecutable } from '../rpc/binary.js'
import type { CodexHub } from '../rpc/hub.js'

export interface CodexSessionDeps {
  /** The shared connection (already retained for this session). */
  readonly hub: CodexHub
  /** Give the session's retain back (the last one starts the idle close). */
  readonly release: () => void
  readonly target: OpenTarget
  /** Where a created thread runs (a resumed one keeps its own). */
  readonly cwd: string
  /** Effective server home, including a captured CODEX_HOME fallback. */
  readonly codexHome?: string
  readonly prefs: CodexPrefs
  readonly config?: Rec
  readonly auth?: CodexAuthRuntime
  readonly channels?: CodexChannelsRuntime
  /** Aliases captured with the hub's launch route, not the live channel picker. */
  readonly channelModels?: Readonly<Record<string, string>>
  readonly executable: CodexExecutable & { readonly version?: string }
  readonly host: {
    debug(message: string): void
    readonly sandboxAvailable?: boolean
    readonly mcpServers?: readonly HostMcpServer[]
    /** The host's live language, when the caller has one: a session the host
     *  opened has already installed it in `detect()`/`open()`, and a caller
     *  that builds the deps itself (a regression fixture) says so here or
     *  keeps the documented `zh` fallback. */
    locale?(): BackendLocale
  }
  /** Notices to show once the channel subscribes (start-time findings). */
  readonly startNotices?: readonly string[]
  /** Facts `/doctor` reports beside the session's own. */
  readonly doctor?: { readonly bubblewrapMissing?: boolean }
  readonly clock?: RpcClock
  /** Wall clock for event times (fixtures inject one). */
  readonly now?: () => number
  /** How long an interrupt may go unanswered before the turn is closed here. */
  readonly forceSettleMs?: number
}

/** The thread settings a session opened with (from the start/resume answer). */
export interface OpenedThread {
  readonly threadId: string
  readonly cwd: string
  readonly model: string
  readonly provider: string
  readonly effort: string | null
  readonly modeId: CodexModeId | 'custom' | 'plan'
  readonly permissionMode: CodexModeId | 'custom'
  readonly approvalPolicy?: unknown
  readonly sandboxPolicy?: unknown
  readonly collaborationMode?: Rec
  readonly title?: string
  /** `active` when a resumed thread is mid-turn. */
  readonly running: boolean
}
