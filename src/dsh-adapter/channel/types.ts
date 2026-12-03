import type { ChannelUi } from '../../adapter/ports/channel-ui.js'
import type { AttachedContext, RawTrajEvent, ChatRow, ToolRow, ToolCallView, ToolFileDiff, ToolPresentedFile, ToolResultView, SubagentRow, JobGroupRow, JobRow, TokenUsage, TokenBucket, CostTokenBuckets, SessionCostByModel, SubagentCostEntry, NotificationItem, ChannelGoal, TodoPanelItem, LoadedContext, LoadedContextEntry, LoadedContextFile, LoadedContextSkill, LoadedContextTool, PendingMessage, SubagentControl, SubagentTranscriptView, JobControl, StagedImageInput, StagedImageAdjustment, StagedImageHandle, ComposerImageRef, ComposerSubmission, ExternalCommandOutcome, TranscriptImage, ResumeResult, EffortOption, PermissionPresetSnapshot, PermissionPresetAvailability, PermissionPresetOption, PermissionPresetCurrent, PresetOption, SkillInfo, CredentialStatus, AgentViewRow, AgentViewStatus, AgentViewDispatchResult, BackgroundResult, BackendModeOption, BackendChannelOption, TrajectorySource } from '../../adapter/ports/channel-view.js'
export type { AttachedContext, ChatRow, ToolRow, ToolCallView, ToolFileDiff, ToolPresentedFile, ToolResultView, SubagentRow, JobGroupRow, JobRow, TokenUsage, TokenBucket, CostTokenBuckets, SessionCostByModel, SubagentCostEntry, NotificationItem, ChannelGoal, TodoPanelItem, LoadedContext, LoadedContextEntry, LoadedContextFile, LoadedContextSkill, LoadedContextTool, PendingMessage, SubagentControl, SubagentTranscriptView, JobControl, StagedImageInput, StagedImageAdjustment, StagedImageHandle, ComposerImageRef, ComposerSubmission, ExternalCommandOutcome, TranscriptImage, ResumeResult, EffortOption, PermissionPresetSnapshot, PermissionPresetAvailability, PermissionPresetOption, PermissionPresetCurrent, PresetOption, SkillInfo, CredentialStatus, AgentViewRow, AgentViewStatus, AgentViewDispatchResult, BackgroundResult, BackendModeOption, BackendChannelOption, TrajectorySource } from '../../adapter/ports/channel-view.js'

import { type AgentStatus } from '@deepseek-ai/dsh-agent'
import type { LlmModelInfo, LlmProviderInfo } from '@deepseek-ai/dsh-llm'
import {
  type ContentBlock,
  type StreamChunk
} from '@deepseek-ai/dsh-llm'
import { type SessionEvent } from '@deepseek-ai/dsh-session'
import { type CommandCompletion, type LocalCommand } from '../../commands.js'
import type { SpinnerMode } from '../../components/Spinner/spinnerMode.js'
import { type BalanceResult } from '../../deepseekBalance.js'
import { type SessionModeSpec } from '../../sessionModes.js'
import { type PageMarginSetting, type ScrollGutterMode, type StatusBarConfig, type ToolBackground } from '../../tuiDisplayPrefs.js'
import { type FileCandidate } from '../../utils/fileSuggestions.js'
import type {
  TuiRewindMode
} from '../extension-events.js'
import { type BackgroundJobState, type BackgroundJobStatus } from '../jobs.js'
import type { OAuthProviderStatus, ProviderSetupHost } from '../providerWizard.js'
import { type RecapOutcome } from '../recap.js'
import { type TuiSceneDescriptor } from '../scenes.js'
import {
  type PreviewEntry,
  type SessionSummary
} from '../sessions/index.js'
import {
  type SessionTreeData
} from '../sessionTree.js'
import { type TuiSettingsSection } from '../settings-sections.js'
import type { SettingsHost } from '../settingsEditor.js'
import { type SubagentState } from '../subagents.js'
import { type TuiWorkspaceCommand, type TuiWorkspaceCommandResult, type TuiWorkspaceTarget } from '../workspaces.js'

/** Which historical token readings a view-triggered backfill may read. */
export type SubagentTokenRequestScope = 'cumulative' | 'last' | 'all'

/**
 * The historical token backfill travels on the control the views already
 * hold: only a view knows when a row is visible, and `SubagentControl` is the
 * one channel seam every surface receives. The projection owns the
 * implementation; the port owns the (optional) member, so a stub channel
 * without it simply shows the missing reading as `—`.
 */
declare module '../../adapter/ports/channel-view.js' {
  interface SubagentControl {
    /**
     * Read the missing historical token readings for one child on demand
     * (DESIGN D5): a dashboard card asks for cumulative totals when it mounts,
     * the detail asks for both. Per agent and scope the projection reads at
     * most once, a miss is final (`—`, never a retry loop), and an answer that
     * settles after a session swap is fenced out.
     */
    requestTokens?(agentId: string, scope?: SubagentTokenRequestScope): void
  }
}

/** dsh-llm LlmRuntime as the side-question needs it: one streaming call. */
export type SideQuestionLlm = {
  stream(options: object): AsyncIterable<StreamChunk>
}

export type PermissionPresetService = {
  names?: unknown
  current?: (events: readonly RawTrajEvent[]) => unknown
  optionOf?: (name: string) => unknown
}

export type ChannelImageBlock = Extract<ContentBlock, { type: 'image' }>

export type ChannelImageMediaType = ChannelImageBlock['attachment']['mediaType']

/** The dsh-tools registry seam dsh-tui reads presentations through. The
 *  registry lives on the host plane; `get` takes the live agent as the
 *  scope so a preset's own tool definitions resolve (dsh-host-apiproxy's
 *  presenter pattern). */
export interface ToolsRegistryLike {
  get(name: string, scope?: unknown): {
    presentCall?(args: unknown): unknown
    presentResult?(args: unknown, result: unknown): unknown
  } | undefined
}

/** Re-derives the presentation views foldRows dropped, threaded into
 *  foldBack (module-level, no ctx access) by the channel. */
export interface ToolViewPresenter {
  call(name: string, rawArgs: string): ToolCallView | undefined
  result(name: string, rawArgs: string, data: SessionEvent<'tool/result'>['data']): ToolResultView | undefined
}
/** Raw host implementation; the renderer receives ChannelUi instead. */
export interface Channel extends Omit<ChannelUi, 'pluginScene' | 'traceEvents' | 'trajectorySource' | 'trajectoryLaneEvents'> {
 readonly pluginScene: TuiSceneDescriptor | undefined
 traceEvents(): readonly RawTrajEvent[]
 /** The mounted trajectory source's three-state report (see ChannelUi). */
 trajectorySource(): TrajectorySource
 /** Lane drilldown reads (see ChannelUi). */
 trajectoryLanes(): readonly import('../../adapter/ports/channel-view.js').TrajectoryLane[]
 trajectoryLaneEvents(agentId: string, descendants?: boolean): readonly RawTrajEvent[]
 /** Localized mounted-source label (see ChannelUi). */
 trajectoryBackendLabel(): string
 releaseContributions(): void
}
type MutableChannelView = { -readonly [K in keyof ChannelUi]: ChannelUi[K] }

/** Internal writable store; command signatures are owned once by ChannelUi. */
export interface ChannelState extends Omit<MutableChannelView, 'rows' | 'notifications' | 'todos' | 'pending' | 'tpsSamples' | 'subagents' | 'backgroundJobs' | 'pluginScene' | 'traceEvents' | 'trajectorySource'> {
  /** False defers a concrete default until the capability catalog becomes available. */
  setDefaultEffort(id: string | undefined): void | false

  rows: ChatRow[]
  notifications: NotificationItem[]
  /** Per-turn tps samples (sparkline history), oldest first. */
  tpsSamples: { tps: number; at: number }[]
  /** Latest todo-list snapshot (see the public Channel type). */
  todos: TodoPanelItem[]
  /** Messages submitted while working, awaiting their turn/step boundary.
   *  Driven by agent inbox events (inserted/claimed/discarded). */
  pending: PendingMessage[]
  /** Open plugin scene mirrored from the scenes runtime (see the public Channel type). */
  pluginScene: TuiSceneDescriptor | undefined
  /** Active subagents roster (see the public Channel type). */
  subagents: readonly SubagentState[]
  /** Background jobs of the current session (see the public Channel type). */
  backgroundJobs: readonly BackgroundJobState[]
  /** @internal event bump (the public `notify(text)` posts a notification). */
  emit(): void
  /** @internal frame-aligned emit for high-frequency streaming deltas:
   *  version bumps synchronously but listeners fire at most once per 16ms
   *  window (trailing edge). */
  emitStream(): void
  /**
   * Bind the plugin's approval store (post-construction): row derivation
   * reads its parked ask ids for the "needs input" state, and its emits
   * re-publish as agent-view changes.
   */
  bindApprovalStore(store: {
    pendingAgentIds(): readonly string[]
    pendingAgentDetail(agentId: string): { toolName: string; reason?: string; command?: string } | undefined
    subscribe(listener: () => void): () => void
  }): void
  /** See {@link Channel.releaseContributions}. */
  releaseContributions(): void
  /** Live session event log (see the public Channel type, `/trace`). */
  traceEvents(): readonly RawTrajEvent[]
  /** The mounted trajectory source's three-state report (see ChannelUi). */
  trajectorySource(): TrajectorySource
}

export type FileSuggestionFs = {
  resolve(path: string): Promise<{ displayPath: string }>
  listDir(target: { displayPath: string }): Promise<Array<{ name: string; type: 'file' | 'directory' | 'other'; target?: { displayPath: string } }>>
}

/** One pending-row snapshot handed to `trackPending` before a submit: the
 *  dock re-sends it later, so everything the message needs to be rebuilt
 *  (`contexts` included) travels with it. */
export interface PendingTrackInput {
  readonly id: string
  readonly text: string
  readonly images?: readonly ComposerImageRef[]
  readonly contexts?: readonly AttachedContext[]
}

/** The fs-service surface `@`-mention expansion consumes (dsh-fs-local). */
export interface MentionFs {
  resolve(path: string): Promise<{ displayPath: string }>
  stat(target: { displayPath: string }): Promise<{ type: 'file' | 'directory' | 'other' } | undefined>
  readText(target: { displayPath: string }): Promise<string>
  readBytes?(target: { displayPath: string }, signal: AbortSignal | undefined, maxBytes: number): Promise<Uint8Array>
  listDir(target: { displayPath: string }): Promise<Array<{ name: string; type: 'file' | 'directory' | 'other' }>>
}

export type MentionImageBlock = ChannelImageBlock

export type MentionImageMediaType = ChannelImageMediaType

/** Attachment subset used to turn an image path into a durable user block. */
export interface MentionAttachments {
  readonly imageLimits: {
    readonly maxImageBytes: number
    readonly maxImagesPerMessage: number
    readonly maxMessageImageBytes: number
    /** Per-side intrinsic pixel cap (mirrored from the upstream store's
     *  ImageAttachmentLimits — used by the composer's ingress resample). */
    readonly maxImageDimension: number
    /** Total-pixel cap ditto. */
    readonly maxImagePixels: number
    readonly mediaTypes: readonly MentionImageMediaType[]
  }
  saveImage(input: { data: Uint8Array; mediaType: MentionImageMediaType; name?: string }): Promise<MentionImageBlock['attachment']>
}

/** One mention target that resolved and stat'ed to something attachable. */
export interface ResolvedMention {
  target: { displayPath: string }
  info: { type: 'file' | 'directory' | 'other' }
}

export interface MentionExpansion {
  /** Model-facing blocks: the typed text first, one block per attachment. */
  blocks: ContentBlock[]
  /** Paths that resolved and were attached (for the confirmation notice). */
  attached: string[]
  /** Mention tokens that failed to resolve (kept literal, warned about). */
  missing: string[]
  /** Store-reported transformations for successfully attached mention images. */
  imageAdjustments?: { path: string; adjustment: StagedImageAdjustment }[]
  /** Controlled admission refusals, excluding arbitrary filesystem/store errors. */
  imageFailures?: { path: string; reason: string }[]
}
