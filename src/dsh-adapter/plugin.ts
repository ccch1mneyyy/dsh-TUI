import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import React from 'react'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Agent, AgentHandle } from '@deepseek-ai/dsh-agent'
import UserQuestionService from '@deepseek-ai/dsh-user-questions'
import * as toolAskUser from '@deepseek-ai/dsh-tool-ask-user'
import type { Context } from '@deepseek-ai/cordis'
import type { SettingsNamespace } from '@deepseek-ai/dsh-settings'
import Schema from '@deepseek-ai/schemastery'
import { Config } from './index.js'
import { configValues, createSettingsScope, resolveSettingsNamespace, type RuntimeConfig } from './compat/settings.js'
import { cordisChannelHost } from './channel/cordis-host.js'
import { createCoreChannel, type CoreChannel } from './channel/core/compose.js'
import { attachSessionWorkingActivity } from './channel/session-activity.js'
import { createChannelOwner } from './channel/owner.js'
import type { ChannelLaunchOptions } from './channel/state.js'
import type { ChannelState } from './channel/types.js'
import { channelOwnerCurrent } from './channel/owner.js'
import { createDshSession } from './backend/session.js'
import { createTuiSettingsService, type DelegateSettings } from './tui-settings.js'
import { EDITABLE_CONFIG_KEYS } from '../settings/definitions.js'
import { kernelEntriesOf, type KernelEntry } from '../components/kernelCatalog.js'
import type { CustomAcpManagerHost } from '../adapter/ports/acp-backends.js'
import { readCustomAcpBackends, removeCustomAcpBackend, saveCustomAcpBackend, validateCustomAcpBackend } from '../acpBackendsStore.js'
import { openBackendStartup, prepareBackendStartup, probeKernels, installSurfaceFor } from './backends.js'
import { backendLabel, getBackend, isBackendIdSyntax, isRegisteredBackend, listBackends, listOfferedBackends, loadBackend, parseBackendChoice, unloadBackends, unregisterCustomAcpBackend, upsertCustomAcpBackend } from './backend-registry.js'
import { installedKernelVersion } from './contract.js'
import type { PluginInstallFlow, PluginInstallSink, PluginInstallStep } from './plugin-install.js'
import type { PluginManageFlow, PluginManageSink, PluginManageStep } from './plugin-manage.js'
import { formatSessionRef } from '../agent/refs.js'
import type { DshNative } from '../agent/capabilities.js'
import type { AgentEvent, PermissionRequestView } from '../agent/events.js'
import type { AgentSession } from '../agent/session.js'
import { createStartingSession } from '../agent/starting-session.js'
import { mountFailureText } from '../sessions/resumeFailure.js'
import { createChannelSceneOutlet } from './channel-scene-outlet.js'
import { mountChannelUi } from './channel-ui.js'
import { bindChannelCommands } from './channel/commands.js'
import { registerTuiChannel } from '../adapter/channel/host-registry.js'
import { createChildStderrReporter, installChildStderrGuard } from './childStderr.js'
import { describeMissingHostService } from './host-service-diagnostics.js'
import { removeClipboardImageDir } from '../utils/clipboard.js'
import { appendCrashLog, serializeCrashDetail, unserializableCrashDetail, type CrashDetail } from '../utils/crashDetail.js'
import { newInstallRequestId, pluginManagerOf, type PluginManagerView } from './plugin-manager.js'
import { logForDebugging } from '../utils/debug.js'
import { clipToWidthGraphemes, createTerminalNotifier, notificationText, type NotificationMethod, type TaskNotifications } from '../ink/terminal-notification.js'
import type { WindowsToastInput, WindowsToastResult } from '../ink/terminal-notification-windows.js'
import { getTerminalFocused } from '../ink/terminal-focus-state.js'
import { createJumpBack, isMarkerFileSession, type JumpBack } from '../ink/jumpback.js'
import { getJumpBackState, setJumpBackEnabled } from '../ink/jumpback-state.js'
import { resolveNotificationMethod } from '../ink/terminal.js'
import { isEnvTruthy } from '../utils/envUtils.js'
import { QuestionStore, bindQuestionStore } from './questions.js'
import type { QuestionItem, QuestionRequest } from '../channel/questions.js'
import { prepareQuestionAnswerer } from './questions-answerer.js'
import { observeQuestionWaits } from './question-wait-notice.js'
import { adapterRuntimeFor } from '../adapter/kernel/runtime-context.js'
import { ApprovalStore, bindApprovalStore, reasonOf } from './approvals.js'
import { PermissionStore } from '../channel/permissions.js'
import { registerPromptDebug } from './promptDebug.js'
import { readActivityFrames } from '../activityPrefs.js'
import { commitFullscreenFactoryMigration, planFullscreenFactoryMigration, readAppliedMigrations } from '../migrationPrefs.js'
import { readModelPref } from '../modelPrefs.js'
import { explicitModelRoute, recordedModelRoute, resolveModelRoute, validateModelRoute } from '../modelRoute.js'
import type { ModelRoute } from '../modelRoute.js'
import { migratePresetPref, presetOverrideFromEnv, readPresetPref } from '../presetPrefs.js'
import { readEffortPref } from '../effortPrefs.js'
import { ChatPresetUnavailableError, composePreset, filterMinimalPresetTools, resolvePersistedSessionMetadata, runningPresetOf } from './presets.js'
import { createFreshAgent, isUnstoredFreshSession } from './fresh-agent.js'
import { ensurePackagedPresets, retireRemovedPackagedPresets } from './packaged-presets.js'
import { registerBundledPresets } from './bundled-presets.js'
import { ensureLegacySessionEventTypes, snapshotLiveSessionEvents } from './compat/index.js'
import { clearResumeTarget, resumeTargetFromArgv, stripResumeArgs, writeResumeTarget } from '../sessionHistory.js'
import { cmdlineArgsOf, initialPromptFromCmdlineArgs } from './startup-args.js'
import { readHomePrefs } from '../homePrefs.js'
import { handoffEventTag, formatHandoffNotice } from '../handoffEvents.js'
import { adoptHeldInputs, collectHeldInputs, heldInputsResumeCommand, takeHeldInputs, writeHeldInputs } from '../heldInputs.js'
import { armFirstFrameAck, beginHandoffAck, handoffAttemptId, ownsAltScreenExit } from '../handoffAck.js'
import { DSH_BACKEND_ID, HOST_NOTICE_ENV, KERNEL_SWITCH_HANDOFF_ENV, LOCAL_REASON_ENV, RESUME_BACKEND_ENV, RESUME_RETRY_ENV, parseBackendId, readKernelPrefs, resolveRememberedBackend, resolveResumeTarget, writeKernelPrefs, type KernelBackendId } from '../kernelPrefs.js'
import { shouldOfferOnboarding } from '../onboardingPrefs.js'
import { resolveSessionCwd } from '../utils/workspaceRoot.js'
import { LAUNCH_PROMPT_SENT_ENV, beginRestartAttempt, blockedUpdateMessages, checkForTuiUpdate, confirmUpdateStorageMigration, describeHostStepReason, describeLauncherStepReason, deliverEngineSkipReport, idleReportMessages, installedTuiVersion, isBootDeadlockTarget, isStandaloneRuntime, isVersionNewer, logRestartEvent, resolveDshProfileName, resolveUpdatePlan, restartTui, updatePlanLayers, updatePlanState, updatePlanSuite, updateTuiAndRestart, writeHandoffNotice, writeLastRunRecord, type TuiRestartOptions, type UpdatePlan } from '../update.js'
import { WORKING_GATE_NOTICES } from '../commands.js'
import { getLang, isLang, resolveStartupLang, setLang, t, writeLangPref } from '../i18n.js'
import { applyBtwContextBudget, applyBtwContextTurns, applyCodeFrameStyle, applyCompanionSkin, applyImageBacking, applyImageTextFallback, applyMathImageBacking, applyMathImageScale, applyMathRendering, applyMermaidDiagrams, applyNerdFontIcons, applyPageMargin, applySidePanelOpen, applySidePanelPanels, applySidePanelRatio, applySidePanelSplitEnabled, ALL_SIDE_PANELS, BTW_CONTEXT_BUDGET_MAX, BTW_CONTEXT_BUDGET_MIN, BTW_CONTEXT_TURNS_MAX, BTW_CONTEXT_TURNS_MIN, DEFAULT_PAGE_MARGIN, DEFAULT_STATUS_BAR, isImageTextFallbackDisabledByEnv, isPageMarginMode, normalizeCacheScope, normalizeJobGroupFold, normalizePageMargin, normalizeScrollGutter, normalizeSidePanelPanels, normalizeSidePanelRatio, normalizePluginFieldsOrder, normalizeStatusBar, normalizeToolBackground, parsePageMarginSpec, parsePluginFieldsOrder, parseSidePanelPanels, resolveMathRendering, type CodeFrameStyle, type ImageBacking, type MathImageBacking, type MathImageScale, type MathRendering, type PageMarginSetting, type ScrollGutterMode, type StatusBarConfig, type ToolBackground } from '../tuiDisplayPrefs.js'
import {
  draftComboConflicts,
  effectiveComboString,
  parseComboDraft,
  setKeymapOverrides,
  SHORTCUT_ACTIONS,
  type ShortcutActionId,
} from '../utils/keymap.js'
import { attachHerdrIntegration } from '../herdr.js'
import { logMouseDebug } from '../utils/debug.js'
import { Chat } from '../screens/Chat.js'
import { openInjectChannel, type InjectChannel, type InjectController } from './inject-channel.js'
import { startSessionMountHeartbeat } from './session-mount-heartbeat.js'
import { reserveMount, reserveNewSession } from '../sessionMounts.js'
import { getHostDialogStore, type TuiDialogRuntime } from './dialogs.js'
import { getHostStatusStore, type TuiStatusRuntime } from './status.js'
import { attachSessionListMetadata } from './session-list-metadata.js'
import { createActivityStore } from './activity-store.js'
import { createContextOccupancyStore } from './context-occupancy.js'
import { createTeamRosterStore } from './team-roster.js'
import { createTimelineStore } from './timeline.js'
import { createExecutionHostStore } from './execution-host.js'
import { createTeamCommandEntry, filterTeamReplacedTools } from './team-mode.js'
import { toolOffered } from './tool-scope.js'
import { getHostToastStore, type TuiToastRuntime } from './toast.js'
import { getHostShortcuts, type TuiShortcutRuntime } from './shortcuts.js'
import { getHostMentions, type TuiMentionRuntime } from './mention-providers.js'
import { getHostThemes, type TuiThemeHost, type TuiThemeRuntime } from './themes.js'
import type { DshAuthService } from './oauth/service.js'
import {
  attachLaunchWorkspaceSession,
  parseWorkspaceExtraDirectories,
  validateWorkspaceExtraDirectories,
  WORKSPACE_EXTRA_DIRECTORIES_ENV,
} from './workspace.js'
import { createLocalWorkspaceRuntime, getHostWorkspaceRuntime } from './workspaces.js'
import { trackHostSettingsSection, type TuiSettingsField, type TuiSettingsFieldWrite, type TuiSettingsSection } from './settings-sections.js'
import { compositionRoot, outsideActivation, withHostRootCapability } from './host-access.js'
import { rootContext } from './cordis-root.js'
import { createRowAttachment } from './row-attachment.js'
import { armAdmissionLoader } from './admission-loader.js'
import { assembleBackendsFromProfile } from './backend-assembly.js'
import { disposeRootSettled } from './root-dispose.js'
import { render, ThemeProvider, AlternateScreen } from '../ui.js'
import { PageMargin } from '../components/PageMargin.js'
import { normalizeSplashFont } from '../components/splashFonts.js'
import { normalizeBrandSetting, resolveBrand, setActiveBrand } from '../branding.js'
import { SETTING_GROUPS, SHORTCUT_FIELD_META, settingField } from '../settings/definitions.js'
import instances from '../ink/instances.js'
import { getShutdownInput, type ShutdownInput } from '../ink/shutdown-input.js'
import { cursorMove, DISABLE_KITTY_KEYBOARD, DISABLE_MODIFY_OTHER_KEYS, DISABLE_WIN32_INPUT_MODE } from '../ink/termio/csi.js'
import { DBP, DFE, DISABLE_MOUSE_TRACKING, ESU, EXIT_ALT_SCREEN, SHOW_CURSOR } from '../ink/termio/dec.js'
import { CLEAR_ITERM2_PROGRESS, CLEAR_TAB_STATUS, supportsTabStatus, wrapForMultiplexer } from '../ink/termio/osc.js'
import { addProcessErrorAbsorber, fatalReasonForExit, registerProcessGuardFatalSink } from '../ink/update-overflow-guard.js'
import { CHANNEL_UI_LIFETIME_ENDED } from '../adapter/channel/ui.js'
import { markBoot } from '../utils/bootTrace.js'
import type { EntrySlot } from './entry-slot.js'
import { TERMINATION_SIGNALS, dieBySignal, type ExitRequest, type ExitRequestAnswer, type ProcessExitSeam, type TerminationSignal } from './process-exit.js'
import { StartupOpenError, type ChannelStartup } from './channel/state.js'

/**
 * Interactive TUI front door for DeepSeek Harness agents.
 *
 * The plugin attaches to (or creates) one agent, renders a chat transcript
 * from the agent's session log and live `session/event` records, and submits
 * user turns through `Agent.followup`. It is a client-driver front door like
 * `dsh-jsonrpc`: the surrounding `cordis.yml` supplies the agent spine, the
 * LLM adapter, and the tool plugins.
 */
/**
 * Fullscreen decision latched across host recomposes. The launcher disposes
 * and re-mounts the plugin tree (teardown → apply() runs again) — a fresh
 * apply() re-resolves `bootedFullscreen` from cordis config, and the
 * settings user layer (settings.yaml) can arrive after the 300ms
 * `settingsReady` bound when the recompose is also re-mounting the settings
 * service. The tree would then mount INLINE and `rendererSettingsFrozen` would
 * swallow the late application — the app lands on the main screen
 * ("exited fullscreen", dead mouse, unpinned input) until restart. A
 * session that already mounted fullscreen must never regress on a
 * recompose: latch the decision.
 */
let lastBootedFullscreen: boolean | undefined
// Image preferences also stay fixed across host recomposes until /restart.
let lastBootedTerminalImages: boolean | undefined
// A replacement's first process already sent the launch prompt. Read once per
// process (a recompose must not resend it) and dropped from the environment,
// so a `dsh-tui "prompt"` run from inside the session keeps its own prompt.
const launchPromptSent = process.env[LAUNCH_PROMPT_SENT_ENV] === '1'
delete process.env[LAUNCH_PROMPT_SENT_ENV]

// Kept importable from here: the startup parser moved to its own dependency-free
// module so argv probes can load it without the whole plugin graph.
export { initialPromptFromCmdlineArgs }

/**
 * Extract the startup prompt from raw app argv, excluding session selectors
 * and Web startup flag values. `--trusted-host` consumes multiple authorities
 * up to the next flag; none of them are prompt text (issue #882). An app-level
 * `--` ends flag parsing; all following tokens are literal prompt text.
 */
/**
 * 落地页 / 首启引导该不该在这次启动出现。
 *
 * 只看「用户有没有说要回到哪儿」：`--resume` 目标与首句都算他知道自己要去哪。
 * **工作区目标不算**——`dst` 默认把 cwd 当工作区目标喂进来，算进去就等于在本机
 * 最主流的启动方式下把这两个屏永久关掉（实测事故，见调用点的口径注释）。
 *
 * @param input.launchSessionId - 本次要恢复的会话（--resume / DSH_TUI_RESUME_SESSION）。
 * @param input.initialPrompt - 命令行里带的首句提示词（无则空串）。
 * @returns true 表示这次是「普通启动」。
 */
/**
 * Build the host seam handed to `<Chat customAcp={...} />`: persists custom
 * ACP backend definitions to `~/.dsh-tui/acp-backends.json` and keeps the
 * runtime backend registry synchronized on every save/remove.
 */
export function createCustomAcpManagerHost(options: {
  readonly file?: string
  readonly warn?: (message: string) => void
  readonly listKernelEntries?: () => readonly KernelEntry[]
} = {}): CustomAcpManagerHost<KernelEntry> {
  const { file, warn } = options
  return {
    list: () => readCustomAcpBackends(file, warn),
    save: input => {
      const checked = validateCustomAcpBackend(input)
      if (!checked.ok) return checked
      const existing = getBackend(checked.entry.id)
      if (existing !== undefined && existing.custom !== true) {
        return { ok: false, error: `Backend id "${checked.entry.id}" is already registered` }
      }
      const saved = saveCustomAcpBackend(input, file, warn)
      if (!saved.ok) return saved
      try {
        upsertCustomAcpBackend(saved.entry)
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) }
      }
      return saved
    },
    remove: id => {
      const removed = removeCustomAcpBackend(id, file, warn)
      if (removed) unregisterCustomAcpBackend(id.trim())
      return removed
    },
    listKernelEntries: options.listKernelEntries ?? (() => kernelEntriesOf(listOfferedBackends())),
  }
}

export function isLandingLaunch(input: { launchSessionId?: string; initialPrompt: string }): boolean {
  return input.launchSessionId === undefined && input.initialPrompt === ''
}


/**
 * How this process should treat the TUI frontend, given the terminal it runs on.
 *
 * Three startup identities exist:
 *  1. `dsh-tui` / standalone — the user explicitly asked for the terminal UI;
 *  2. Web / Tauri / other GUI hosts — the profile merely has dsh-tui installed
 *     and the current process is NOT a dsh-tui frontend. stdout is a pipe or
 *     null there, and mounting a TUI would fail the whole composition.
 *
 * The official launcher (and the standalone runtime) mark explicit launches,
 * so an explicit `dsh-tui` run without a TTY keeps failing loudly, while
 * foreign hosts skip the plugin and let the host boot.
 */
export type TuiHostMode = 'interactive' | 'invalid-explicit-launch' | 'headless-host'

export function resolveTuiHostMode(
  stdoutIsTTY = process.stdout.isTTY === true,
  env: NodeJS.ProcessEnv = process.env,
): TuiHostMode {
  if (stdoutIsTTY) {
    return 'interactive'
  }

  const explicitTuiLaunch =
    env.DSH_TUI_LAUNCHER_VERSION !== undefined || isStandaloneRuntime()

  return explicitTuiLaunch ? 'invalid-explicit-launch' : 'headless-host'
}

/** How a host other than the dsh-tui Config row starts the runtime. */
export interface RuntimeApplyOptions {
  /**
   * Mount before the non-DSH startup session opens and adopt it once open
   * (standalone entry only; the profile path's DSH fallback needs the open to
   * settle before the mount).
   */
  readonly deferBackendOpen?: boolean
  /** The DSH profile for a host whose argv has no `--profile`: `/update` and the settings import use it. */
  readonly profile?: string
  /**
   * The standalone entry composes after the mount. On the DSH kernel: mount on
   * a placeholder session; the profile's dsh-tui row later calls `attachDsh`.
   */
  readonly entrySlot?: EntrySlot
  /** The entry's rebuilt Config lacks the patch's Config row: do not re-resolve the kernel. */
  readonly entryKernel?: KernelBackendId
  /** Bare root: no DSH kernel or profile services on this launch. */
  readonly localReason?: { readonly code: string; readonly message: string }
  /** Filled with this runtime's exit funnel once mounted, cleared on teardown. */
  readonly exitSeam?: ProcessExitSeam
}

/**
 * The jump-back capability one notification may promise (D4/D7/D8), as the
 * orchestration in `../ink/jumpback.js` provides it. A regression injects a
 * recorder here; production passes this process's orchestration.
 */
export type TaskCompletionJumpBack = Pick<JumpBack, 'probe' | 'ensureProtocol' | 'writeMarker'>

/** Where a Windows notification announcement delivers, and where it falls back to. */
export interface TaskCompletionDelivery {
  /** Live inventory from the running profile; installed packages alone do not own events. */
  pluginManager?: Pick<PluginManagerView, 'listPlugins'>
  /** Live owner/settings permission for pending native dispatch and fallback. */
  canDispatch?: () => boolean
  /** Hand the notification to the native toast transport (D8 keeps the dedup inside it). */
  toast(input: WindowsToastInput): Promise<WindowsToastResult>
  /** The terminal bell, used when the native transport is unavailable. */
  terminal(title: string, message: string): void
  /**
   * Jump-back ports (D4/D7); absent, this process's orchestration is used
   * once the setting is on. Nothing is asked at all while the setting is off.
   */
  jumpback?: TaskCompletionJumpBack
  /**
   * The session this notification belongs to (D8): it names the documented marker
   * file. Absent or unusable, a stable per-process name is used instead.
   */
  sessionId?: string
  /**
   * The platform this delivery runs on (D4's win32 gate); defaults to
   * `process.platform`. The regression injects it so the launch decision is
   * assertable on a POSIX runner, mirroring the toast transport's own port.
   */
  platform?: NodeJS.Platform
  /**
   * Whether an active external notifier owns this announcement. Defaults to
   * yielding. Set `false` for a notice the external plugin does not cover:
   * yielding hands the announcement to that plugin, and for a notice it cannot
   * name (a plan review is not an approval and not an `ask_user_question` call)
   * only the plugin's generic idle notice would remain, which does not say what
   * is waiting.
   */
  yieldToExternal?: boolean
}

/** The two live task-notification settings both delivery paths read. */
export interface TaskNotificationSettings {
  /** When a notification is announced at all: `off` suppresses it entirely. */
  condition: TaskNotifications
  /** How it is delivered: the native toast here, a terminal sequence or the bell there. */
  method: NotificationMethod
}

/** The terminal notifier the host configures, as `createTerminalNotifier` returns it. */
export type TerminalNotifier = ReturnType<typeof createTerminalNotifier>

/** The live task-notification settings and their one writer. */
export interface TaskNotificationSettingsHandle {
  /** The current values; the toast branch and the terminal fallback read these. */
  readonly settings: TaskNotificationSettings
  /**
   * Adopt a new condition/method: the terminal notifier and the toast branch
   * both read these, so one writer keeps them in step.
   * @param condition - The new condition, or undefined for the default.
   * @param method - The new method, or undefined for the default.
   */
  configure(condition: TaskNotifications | undefined, method: NotificationMethod | undefined): void
}

/**
 * Create the live task-notification settings around a notifier.
 *
 * The notifier holds the values for the terminal path, and the Windows branch
 * needs the same two before it can decide whether to spawn anything. One writer
 * keeps them in step - `applyDisplay` is the second caller, for a live /settings
 * edit.
 * @param notifier - The terminal notifier to configure.
 * @param initial - The values this launch starts with.
 * @returns The settings and the single function that changes them.
 */
export function createTaskNotificationSettings(
  notifier: TerminalNotifier,
  initial: TaskNotificationSettings,
): TaskNotificationSettingsHandle {
  const settings: TaskNotificationSettings = { ...initial }
  return {
    settings,
    configure(condition, method) {
      settings.condition = condition ?? 'unfocused'
      settings.method = method ?? 'auto'
      notifier.configure(condition, method)
    },
  }
}

/**
 * Whether a notification is announced at all: the one gate shared by task
 * completions and waiting interruptions, asked before the Windows transport so
 * a suppressed notification never costs a PowerShell process, and so a
 * delivered toast never also rings the bell. The Windows fallback re-enters
 * through `ringTaskCompletion`, which carries this answer instead of asking the
 * focus question again after the awaits.
 * @param settings - The live notification settings.
 * @param stdoutTty - Whether stdout is a TTY right now.
 * @param focused - Whether the terminal reports focus right now.
 * @returns True when the switch and the focus policy say this notification is due.
 */
export function notificationAlertsEnabled(settings: TaskNotificationSettings, stdoutTty: boolean, focused: boolean): boolean {
  return stdoutTty && settings.condition !== 'off' && !(settings.condition === 'unfocused' && focused)
}

/**
 * Ring the terminal for a notification the host's gate already approved.
 *
 * The gate asks whether the terminal is focused; this port runs after the toast's
 * await, which is up to 30 s of PowerShell. Asking the focus question a second
 * time here would drop the bell for a user who came back to the terminal in that
 * window - while the log had already reported it rung (AC-5). The decision
 * travels in instead. `notify()` is synchronous, so the override covers exactly
 * this call.
 * @param notifier - The terminal notifier the host configured.
 * @param settings - The live settings the decision was taken from.
 * @param title - The localized title.
 * @param message - The single-line summary; empty rings for the title alone.
 */
export function ringTaskCompletion(notifier: TerminalNotifier, settings: TaskNotificationSettings, title: string, message: string): void {
  // A later explicit off still cancels sound; merely regaining focus does not.
  notifier.configure(settings.condition === 'unfocused' ? 'always' : settings.condition, 'bel')
  try {
    notifier.notify(title, message)
  } finally {
    notifier.configure(settings.condition, settings.method)
  }
}

/**
 * Show one notification toast and answer for what it did.
 *
 * Exactly one answer reaches the terminal path: `unavailable` rings the bell
 * (AC-5), because the alternative is a notification the user never learns
 * about. `shown` is already delivered and `yielded` belongs to the external
 * notifier (D8/AC-6) — ringing after either would remind the user twice.
 *
 * The transport is a parameter so the regression can drive all three answers
 * without a toast, a registry write or a child process.
 * @param title - The localized title.
 * @param message - The single-line summary; empty shows the title alone.
 * @param backendId - The session the notification speaks for; a DSH plugin only covers DSH events.
 * @param delivery - The toast port, and the terminal path to fall back to.
 */
export async function deliverTaskCompletionOnWindows(
  title: string,
  message: string,
  backendId: string,
  delivery: TaskCompletionDelivery,
): Promise<void> {
  let target = refreshJumpBackMarker(delivery)
  let externalNotifierActive = false
  // A delivery that opts out keeps `false` without paying for the inventory read:
  // the caller already knows the external plugin does not cover this notice.
  if (backendId === 'dsh' && delivery.pluginManager !== undefined && delivery.yieldToExternal !== false) {
    try {
      const plugins = await delivery.pluginManager.listPlugins()
      externalNotifierActive = plugins.some(plugin => plugin.enabled && plugin.fiberPhase === 'active'
        && ['@baobaolaodie/cc-dsh-notifier', 'cc-dsh-notifier'].includes(plugin.moduleName))
    } catch {
      logForDebugging('external notifier inventory unavailable; using the built-in Windows notification')
    }
  }
  // The inventory await is a toggle boundary too: a switch turned off while it
  // ran already cleaned up, so the target taken before it must not register or
  // promise anything now.
  if (target !== undefined) {
    const state = getJumpBackState()
    if (!state.enabled || state.generation !== target.generation || !ownerAllows(delivery)) {
      target = undefined
    }
  }
  // An external notifier ships this notification: only a toast this process sends
  // can come back here, so no probe and no registration - the URI would never
  // be clicked.
  const launch = target === undefined || externalNotifierActive ? undefined : await jumpBackLaunch(target, delivery)
  const result = await delivery.toast({
    title,
    message,
    externalNotifierActive,
    canDispatch: delivery.canDispatch,
    launch,
  })
  if (result.status !== 'unavailable' || delivery.canDispatch?.() === false) return
  // AC-5 wants the bell, not a silent loss - and the reason is what makes the
  // pair "toast missing + bell rang" explainable afterwards. Ring first, then
  // report: the port rings for a notification the gate already approved, and a line
  // written ahead of the action is how the fallback came to log a bell that a
  // second look at the focus had eaten.
  const cause = result.detail === undefined ? result.reason : `${result.reason}: ${result.detail}`
  delivery.terminal(title, message)
  logForDebugging(`windows toast unavailable (${cause}); using the terminal fallback`)
}

/** Where the documented activation URI starts; the helper parses it (D6). */
const JUMP_BACK_LAUNCH_PREFIX = 'dsh-tui:activate?m='

let sharedJumpBack: JumpBack | undefined

/**
 * The jump-back orchestration for this process: one instance, so the protocol
 * key it registered and the marker files it wrote are exactly what `cleanup()`
 * removes. A per-notification instance would lose that bookkeeping and
 * leak both.
 */
function jumpBackForProcess(): JumpBack {
  sharedJumpBack ??= createJumpBack()
  return sharedJumpBack
}

/**
 * The marker file's name for one notification (D8): the backend's session id when
 * it is a safe file name, else a name for this process. A missing id is no
 * reason to skip the documented file - the toast still names this pane.
 * @returns A file name that cannot leave the marker directory.
 */
function markerFileName(sessionId: string | undefined): string {
  return sessionId !== undefined && isMarkerFileSession(sessionId)
    ? sessionId
    : `process-${process.pid}`
}

/** The pane this notification speaks for: its marker, orchestration and enable generation. */
interface JumpBackTarget {
  readonly marker: string
  readonly jumpback: TaskCompletionJumpBack
  /** The enable generation the marker was written under; a later toggle supersedes it. */
  readonly generation: number
}

/**
 * Refresh the documented marker file for this notification (D8).
 *
 * The file is written before the toast's ownership is known: an external
 * notifier may deliver this notification, but an external plugin reading the
 * documented seam still has to find this session's marker (AC-9). Only the
 * probe that decides whether a click can be promised comes later.
 * @param delivery - The ports for this notification; `jumpback` defaults to this
 *   process's orchestration.
 * @returns The marker and its orchestration, or undefined when jump-back is
 *   off, off Windows, has no marker yet, or the port refuses to write.
 */
function refreshJumpBackMarker(delivery: TaskCompletionDelivery): JumpBackTarget | undefined {
  // The title writer tags a pane only on Windows; promising a jump anywhere
  // else is a dead click. A disabled switch costs nothing and comes first.
  const { enabled, marker, generation } = getJumpBackState()
  if (!enabled || marker === null || (delivery.platform ?? process.platform) !== 'win32') return undefined
  const jumpback = delivery.jumpback ?? jumpBackForProcess()
  try {
    // `writeMarker` answers undefined, not a throw, when the directory is not
    // writable. A target without its documented file would still allow a probe
    // and a registration, so a click would promise a jump other instances
    // cannot see (and cannot use to judge this one alive).
    if (jumpback.writeMarker(markerFileName(delivery.sessionId), marker) === undefined) {
      logForDebugging('jumpback: the launch could not be prepared; sending the plain toast', {
        step: 'marker',
        detail: 'the marker file was not written',
      })
      return undefined
    }
    return { marker, jumpback, generation }
  } catch (error) {
    // The delivery path is fire-and-forget: a port that throws must cost the
    // jump-back promise, never the notification itself (AC-3/AC-10). One
    // message covers both preparation steps; `step` says which one failed.
    logForDebugging('jumpback: the launch could not be prepared; sending the plain toast', {
      step: 'marker',
      detail: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * Whether the host still owns this notification. A throwing callback is a released
 * owner, not a reason to break the delivery path: the promise is the only thing
 * it may cost.
 */
function ownerAllows(delivery: TaskCompletionDelivery): boolean {
  try {
    return delivery.canDispatch?.() !== false
  } catch (error) {
    logForDebugging('jumpback: the owner check threw; treating the owner as released', {
      detail: error instanceof Error ? error.message : String(error),
    })
    return false
  }
}

/**
 * Ask whether this notification may carry a jump-back URI (D4/D7).
 *
 * The marker file was already refreshed by {@link refreshJumpBackMarker}; this
 * step only spends the half second a probe costs. It must prove exactly one
 * target (AC-3), and a refused protocol registration also answers no URI - a
 * click whose handler is missing is a dead click (D7). Every skip leaves its
 * stage and reason in the debug log.
 * @param target - The marker and the orchestration that must prove it reachable.
 * @returns The activation URI, or undefined for the plain toast.
 */
async function jumpBackLaunch(target: JumpBackTarget, delivery: TaskCompletionDelivery): Promise<string | undefined> {
  // The setting can be turned off while this notification waits for its probe or
  // for the registry. A stale preparation must not write the key back: the
  // disable already ran its cleanup, and the click would outlive the switch.
  const stillWanted = (): boolean => {
    const state = getJumpBackState()
    return state.enabled && state.generation === target.generation && ownerAllows(delivery)
  }
  if (!stillWanted()) return undefined
  try {
    const probe = await target.jumpback.probe(target.marker)
    if (!probe.capable || !stillWanted()) return undefined
    if (!await target.jumpback.ensureProtocol(probe.helperPath)) return undefined
    if (!stillWanted()) return undefined
    return `${JUMP_BACK_LAUNCH_PREFIX}${target.marker}`
  } catch (error) {
    // Same rule as the marker refresh: the jump-back promise is all a throwing
    // port may cost (AC-3/AC-10).
    logForDebugging('jumpback: the launch could not be prepared; sending the plain toast', {
      step: 'probe',
      detail: error instanceof Error ? error.message : String(error),
    })
    return undefined
  }
}

/**
 * Publish the documented marker file as soon as the setting is turned on (D8).
 *
 * The notification path refreshes it per notification, but between the flip and
 * the first notification an external reader already sees the switch on and would
 * find no file for the current session (AC-9). Only a session whose id can name
 * the documented `<session>.json` is published: the per-notification fallback
 * (`process-<pid>.json`) exists for a toast that still needs a name, while here
 * a reader looking the session up would find nothing either way.
 *
 * Best-effort by the same rule as the delivery path: the switch was already
 * published, and a throwing port may cost the seam, never the settings edit.
 * @param sessionId - The current session's id, when the host has one yet.
 * @param platform - The host platform; only Windows tags panes (D2).
 */
function refreshEnabledMarker(
  jumpback: Pick<JumpBack, 'writeMarker'>,
  sessionId: string | undefined,
  platform: NodeJS.Platform,
): void {
  const { enabled, marker } = getJumpBackState()
  if (!enabled || platform !== 'win32' || marker === null) return
  if (sessionId === undefined || !isMarkerFileSession(sessionId)) return
  try {
    if (jumpback.writeMarker(sessionId, marker) === undefined) {
      logForDebugging('jumpback: the enabled marker file was not written', { sessionId })
    }
  } catch (error) {
    logForDebugging('jumpback: the enabled marker file could not be refreshed', {
      detail: error instanceof Error ? error.message : String(error),
    })
  }
}

/**
 * Every cleanup a disable started, chained so a later enable orders its marker
 * write after the delete that owns the same documented path. The chain is
 * append-only on purpose: a stale enable that awaited an older link must never
 * replace the tail and drop a newer cleanup (review 2026-11-01).
 */
let cleanupChain: Promise<void> = Promise.resolve()

/**
 * Publish one jump-back settings resolution and act on the transition
 * (D1/D4/D8). Enabling sweeps stale marker files once and refreshes the
 * documented seam for the current session; disabling is a cleanup point of its
 * own (AC-1/AC-9), not merely a title rewrite.
 *
 * `cleanup()` removes only what THIS process registered or wrote - another
 * instance's protocol key survives - and is a no-op for a process that
 * never did either, so a disabled boot path is unchanged. The sweep is
 * win32-gated inside the orchestration, so no second platform judgment is made
 * for it; the marker refresh needs the platform here because it happens before
 * any port proves the host. Exported for the regression, which drives the same
 * transition the settings watch calls.
 * @param platform - The host platform; defaults to this process's, injectable
 *   for the regression, which runs on POSIX CI.
 */
/**
 * Compile the helper once the user enables jump-back, off the notification path:
 * the first notification then pays the probe's half second, not the csc run.
 */
function warmJumpBackHelper(): void {
  void import('../ink/notify-helper/compile.js')
    .then(module => module.ensureHelper())
    .catch((error: unknown) => {
      logForDebugging('jumpback: helper warm-up failed', {
        detail: error instanceof Error ? error.message : String(error),
      })
    })
}

export async function applyJumpBackSetting(
  jumpback: Pick<JumpBack, 'sweepStale' | 'cleanup' | 'writeMarker'>,
  enabled: boolean,
  sessionId?: string,
  platform: NodeJS.Platform = process.platform,
): Promise<void> {
  const wasEnabled = getJumpBackState().enabled
  setJumpBackEnabled(enabled)
  if (enabled && !wasEnabled) {
    // The generation this enable published: a later toggle changes it, and a
    // stale enable must never publish a marker under the replacement's nose.
    const generation = getJumpBackState().generation
    // Every cleanup that started before this enable owns the documented path
    // for a while. The chain is append-only, so the tail captured here covers
    // all of them; a stale enable must not reset it, or a newer cleanup goes
    // untracked and deletes the marker this generation is about to write.
    await cleanupChain
    if (getJumpBackState().generation !== generation || !getJumpBackState().enabled) return
    jumpback.sweepStale()
    refreshEnabledMarker(jumpback, sessionId, platform)
  } else if (!enabled && wasEnabled) {
    // Append instead of starting a parallel delete: a quick re-enable then
    // orders its marker write after every cleanup that started before it, and
    // a stale enable that awaited an older link cannot drop this one. The
    // settings watch does not wait for the transition itself.
    cleanupChain = cleanupChain
      .then(() => jumpback.cleanup())
      .catch((error: unknown) => {
        logForDebugging('jumpback: the cleanup after disabling failed', {
          detail: error instanceof Error ? error.message : String(error),
        })
      })
  }
}

/**
 * The production toast port. The Windows module is imported on first use and
 * never at load time, so this path does not pull it in on a host that never
 * delivers a toast. A load that fails answers like any other unavailable
 * transport instead of throwing: this path is fire-and-forget, and the caller
 * still has the bell.
 */
async function showWindowsToast(input: WindowsToastInput): Promise<WindowsToastResult> {
  try {
    const { notifyWindowsToast } = await import('../ink/terminal-notification-windows.js')
    return await notifyWindowsToast(input)
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    logForDebugging(`windows toast transport failed to load (${detail})`)
    return { status: 'unavailable', reason: 'unexpected', detail }
  }
}

/** Cells a notification body may spend on the session name. */
const NOTIFICATION_SESSION_NAME_MAX_WIDTH = 20

/**
 * The session name as a notification shows it: a localized placeholder while
 * the session is unnamed, and a grapheme-safe clip when a long name would crowd
 * out the tool and reason after it. A Windows toast keeps 80 cells of the body,
 * and the tool and reason are what tell the reader which prompt is waiting, so
 * the name is the only part that gives way.
 * @param sessionTitle - The attached session's title.
 * @returns One plain line fitting the name's share of the body budget.
 */
function notificationSessionName(sessionTitle: string): string {
  const name = notificationText(sessionTitle)
  if (name === '') return t('untitled-session')
  return clipToWidthGraphemes(name, NOTIFICATION_SESSION_NAME_MAX_WIDTH)
}

/**
 * The approval notification body: the session, the tool and the asker's
 * reason, in that order, with empty parts dropped. A session that is not named
 * yet contributes a localized placeholder name rather than vanishing from the
 * body altogether.
 *
 * The reason is host-provided text: DSH's sandbox escalation passes the model's
 * own `justification` through verbatim, so it can carry arbitrary prose. It is
 * normalized to one plain line and capped like the completion preview, but the
 * body makes no redaction promise - the panel keeps the full reason and the
 * gated command, and the tool call's arguments are never read for the body.
 *
 * The session name is the only part that may be shortened: a Windows toast
 * keeps 80 cells of the body, and the tool and reason are what tells the
 * reader which prompt is waiting, so the name is clipped first.
 *
 * Exported like the completion seams above so the regression can assert the
 * exact body without a toast or a live approval request.
 * @param sessionTitle - The attached session's title; empty before it is
 * named, which falls back to a localized placeholder.
 * @param toolName - The tool the prompt gates.
 * @param reason - The asker's reason as the host provides it, when it gave one.
 */
export function approvalNotificationMessage(sessionTitle: string, toolName: string, reason?: string): string {
  const reasonText = reason === undefined ? '' : notificationText(reason)
  return [notificationSessionName(sessionTitle), notificationText(toolName), reasonText]
    .filter(part => part !== '')
    .join('：')
}

/** One approval the notification seam may announce, with the facts its body needs. */
export interface ApprovalNotice {
  /** The attached session's title; empty before it is named. */
  readonly sessionTitle: string
  /** The tool the prompt gates. */
  readonly toolName: string
  /** The asker's reason as the host provides it, when the request carries one. */
  readonly reason?: string
  /** The backend that owns the attached session. */
  readonly backendId: string
}

/**
 * Build the notice for a parked non-DSH prompt, or undefined when the prompt
 * belongs to a subagent: that prompt still parks for the panel and its
 * session-list badge, but it is not this window's waiting prompt and must not
 * raise a notification here.
 * @param request - The parked backend prompt.
 * @param session - The attached session's title and backend.
 * @returns The notice to announce, or undefined when the prompt is not this window's.
 */
export function backendApprovalNotice(
  request: Pick<PermissionRequestView, 'agentId' | 'toolName' | 'reason'>,
  session: { readonly title: string; readonly backendId: string },
): ApprovalNotice | undefined {
  if (request.agentId !== undefined) return undefined
  return {
    sessionTitle: session.title,
    toolName: request.toolName,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    backendId: session.backendId,
  }
}

/**
 * Build the notice for a DSH approval request, or undefined when the request
 * belongs to another agent - a background session or a subagent. Those still
 * park for the panel and its needs-input badge, but only the attached session's
 * ask belongs in this window's notification.
 * @param request - The agent id, tool and resolved reason of the approval request.
 * @param session - The attached agent id, session title and backend.
 * @returns The notice to announce, or undefined for another agent's request.
 */
export function dshApprovalNotice(
  request: { readonly agentId: string; readonly toolName: string; readonly reason?: string },
  session: { readonly attachedAgentId: string | undefined; readonly title: string; readonly backendId: string },
): ApprovalNotice | undefined {
  if (request.agentId !== session.attachedAgentId) return undefined
  return {
    sessionTitle: session.title,
    toolName: request.toolName,
    ...(request.reason === undefined ? {} : { reason: request.reason }),
    backendId: session.backendId,
  }
}

/**
 * Whether a notification queued before the Windows transport may still be
 * dispatched: the window must still own the channel, the switch must not have
 * been turned off, the notice must speak for the session that is attached now,
 * and the interruption it announces must still be waiting. A check that throws
 * counts as released: a state the seam cannot read must not produce a toast
 * about a prompt that may already be gone.
 * @param input - The live facts read at dispatch time.
 * @returns True when the notification is still true enough to show.
 */
export function notificationDispatchAllowed(input: {
  readonly ownerCurrent: boolean
  readonly condition: TaskNotifications
  readonly announcedSessionId: string | undefined
  readonly currentSessionId: string | undefined
  readonly stillWaiting?: () => boolean
}): boolean {
  if (!input.ownerCurrent || input.condition === 'off') return false
  if (input.announcedSessionId !== undefined && input.announcedSessionId !== input.currentSessionId) return false
  if (input.stillWaiting === undefined) return true
  try {
    return input.stillWaiting()
  } catch {
    return false
  }
}

/** The live facts one interruption announcement needs, injected so the seam is testable. */
export interface InterruptionAnnouncerFacts {
  /** The terminal notifier the host configured, for the non-Windows path. */
  readonly notifier: TerminalNotifier
  /** The live notification settings; the one writer mutates this object in place. */
  readonly settings: () => TaskNotificationSettings
  /** Whether the shared focus/off gate says this notification is due right now. */
  readonly alertsEnabled: () => boolean
  /** The platform the delivery method resolves against. */
  readonly platform: NodeJS.Platform
  /** The attached session's id right now; the notice speaks for one session. */
  readonly sessionId: () => string | undefined
  /** Whether the window still owns the channel at dispatch time. */
  readonly ownerCurrent: () => boolean
  /** The DSH plugin inventory, when the host has one. */
  readonly pluginManager: () => Pick<PluginManagerView, 'listPlugins'> | undefined
  /** The native toast transport. */
  readonly toast: (input: WindowsToastInput) => Promise<WindowsToastResult>
  /** The jump-back orchestration this process hands every notification to. */
  readonly jumpback: JumpBack
}

/**
 * Build the entry point that announces one waiting interruption - an approval,
 * a waiting question or a plan review. The body is already
 * decided by the caller; this seam owns the shared focus/off gate, the platform
 * split, the jump-back ports and the dispatch rechecks. The gate runs before
 * the Windows transport so a suppressed notification never costs a PowerShell
 * process, and a delivered toast never also rings the bell.
 * @param facts - The live ports and settings the announcement reads.
 * @returns The function that announces one interruption; `options.yieldToExternal`
 *   is handed to the delivery, `options.stillWaiting` to its dispatch recheck.
 */
export function createInterruptionAnnouncer(facts: InterruptionAnnouncerFacts): (
  title: string,
  message: string,
  backendId: string,
  options?: { readonly stillWaiting?: () => boolean; readonly yieldToExternal?: boolean },
) => void {
  return (title, message, backendId, options) => {
    if (!facts.alertsEnabled()) return
    const settings = facts.settings()
    if (resolveNotificationMethod(settings.method, facts.platform) !== 'windows') {
      facts.notifier.notify(title, message)
      return
    }
    const announcedSessionId = facts.sessionId()
    void deliverTaskCompletionOnWindows(title, message, backendId, {
      pluginManager: facts.pluginManager(),
      yieldToExternal: options?.yieldToExternal,
      canDispatch: () => notificationDispatchAllowed({
        ownerCurrent: facts.ownerCurrent(),
        condition: facts.settings().condition,
        announcedSessionId,
        currentSessionId: facts.sessionId(),
        stillWaiting: options?.stillWaiting,
      }),
      toast: facts.toast,
      terminal: (fallbackTitle, fallbackMessage) => ringTaskCompletion(facts.notifier, facts.settings(), fallbackTitle, fallbackMessage),
      jumpback: facts.jumpback,
      sessionId: announcedSessionId,
      // One platform judgment for the method and the toast gate, so an injected
      // regression sees the same host the delivery pretends to run on.
      platform: facts.platform,
    })
  }
}

/**
 * The waiting-question notification body: the first question's header and
 * question, trimmed and joined, with empty parts dropped. The body only has to
 * say that the session is waiting for an answer - options, detail and link
 * stay in the panel, because a lock screen is the wrong place to choose one.
 * Both parts are host- or model-authored, so they get the same normalization as
 * every other notification body (ANSI/C0 stripped, whitespace collapsed,
 * 200-grapheme cap); a long question therefore cannot push the panel-only
 * context into the notification, and a control sequence cannot reach either
 * transport. Formatting only: {@link questionNotice} decides whether the ask is
 * announced, and under which title.
 * @param questions - The ask's questions, in display order.
 */
export function questionNotificationMessage(questions: readonly QuestionItem[]): string {
  const first = questions[0]
  if (first === undefined) return ''
  return [notificationText(first.header ?? ''), notificationText(first.question)]
    .filter(part => part !== '')
    .join('：')
}

/**
 * The waiting-question notice: whether the ask is announced at all, under which
 * title, and whether an external notifier owns it - decided once here so no
 * caller has to infer it back from the title. A plan review is announced under
 * its own title because what is waiting is a decision on a plan, not an answer
 * to a generic prompt; naming it up front says so before the body is read.
 *
 * The plan review also stays in-house: cc-dsh-notifier announces approvals and
 * `ask_user_question` calls (it listens to `approval/asked` and `tool/call`),
 * and a plan review is neither. Yielding would leave only its generic idle
 * notice, which does not say that a plan review is waiting. An ordinary ask
 * keeps the default and yields to an active external notifier.
 *
 * A batch with nothing to say yields no notice: a title with an empty body is
 * pure noise away from the terminal.
 * @param questions - The ask's questions, in display order.
 */
export function questionNotice(questions: readonly QuestionItem[]): { titleKey: 'question-notification' | 'plan-review-notification'; message: string; yieldToExternal: boolean } | undefined {
  const message = questionNotificationMessage(questions)
  if (message === '') return undefined
  const planReview = questions.some(question => question.intent?.kind === 'plan-review')
  return { titleKey: planReview ? 'plan-review-notification' : 'question-notification', message, yieldToExternal: !planReview }
}

/**
 * The DSH user-questions protocol names the asking agent on the raw request as
 * `agent`; the neutral `QuestionRequest.agentId` is the *subagent* stamp the
 * backend bridge adds. Read structurally, like `reasonOf` reads
 * `displayReason`.
 */
interface DshQuestionOwner {
  /** The agent that asked; absent for agentless wizard requests (`/auth`, `/provider`). */
  readonly agent?: { readonly id: unknown }
}

/**
 * The waiting-question notice for one ask, or undefined when the ask is not this
 * window's. Two shapes name the asker: a backend bridge stamps the asking
 * subagent in `agentId` (that ask still parks in the panel), while a DSH ask
 * carries the protocol's `agent` object and, on the legacy `registerProvider`
 * hosts, reaches this store for every in-process session. Only the attached
 * session's asks become a system notification; an ask with no owner (a local
 * wizard or `/auth`) has nothing to compare and is announced as before.
 * Exported so the regression drives the production guard and title mapping
 * instead of installing its own copy of them.
 * @param request - The ask the store hands the observer, including the DSH
 *   protocol's structural `agent` when present.
 * @param attachedAgentId - The session/agent this window is attached to now.
 * @returns The notice to announce, or undefined when the ask stays in the panel.
 */
export function waitingQuestionNotice(
  request: QuestionRequest & DshQuestionOwner,
  attachedAgentId?: string,
): ReturnType<typeof questionNotice> {
  if (request.agentId !== undefined) return undefined
  const asking = request.agent
  if (asking !== undefined && (attachedAgentId === undefined || String(asking.id) !== attachedAgentId)) return undefined
  return questionNotice(request.questions)
}

export async function apply(ctx: Context, runtimeConfig: RuntimeConfig<Config>, configOwner: Context = ctx, runtimeOptions: RuntimeApplyOptions = {}): Promise<void> {
  const config = configValues<Config>(runtimeConfig)
  const taskNotifier = createTerminalNotifier(process.stdout)
  const { settings: notificationSettings, configure: configureTaskNotifications } = createTaskNotificationSettings(taskNotifier, {
    condition: config.taskNotifications ?? 'unfocused',
    method: config.notificationMethod ?? 'auto',
  })
  configureTaskNotifications(config.taskNotifications, config.notificationMethod)
  // Jump-back (D4/D7/D8): one orchestration per process, cleaned up on
  // this fiber's teardown. Creating it touches nothing - the registry and the
  // marker directory are only reached after the user turns the setting on and a
  // notification is delivered (AC-1). `cleanup()` is a no-op for a process that
  // never registered or wrote, so an off launch exits exactly as before.
  const jumpBack = jumpBackForProcess()
  ctx.effect(() => () => jumpBack.cleanup())
  /**
   * Announce a finished task: the channel's `onTaskComplete` payload and gate,
   * with the Windows method resolved first (`auto` picks the toast there, D2).
   */
  const announceTaskCompletion = (preview: string | undefined, backendId: string): void => {
    if (!notificationAlertsEnabled(notificationSettings, process.stdout.isTTY === true, getTerminalFocused())) return
    const title = t('task-complete-notification')
    const message = preview ?? ''
    if (resolveNotificationMethod(notificationSettings.method, process.platform) !== 'windows') {
      taskNotifier.notify(title, message)
      return
    }
    void deliverTaskCompletionOnWindows(title, message, backendId, {
      pluginManager: pluginManagerOf(ctx),
      canDispatch: () => channelOwnerCurrent(rawChannel) && notificationSettings.condition !== 'off',
      toast: showWindowsToast,
      terminal: (fallbackTitle, fallbackMessage) => ringTaskCompletion(taskNotifier, notificationSettings, fallbackTitle, fallbackMessage),
      jumpback: jumpBack,
      // Read at announce time: the marker file names the session that just
      // completed, not whichever session this process mounted at boot (D8).
      sessionId: rawChannel.sessionRef.sessionId,
    })
  }
  /**
   * The shared interruption seam: focus/off gate, platform split, jump-back
   * ports and dispatch rechecks for a waiting approval, question or plan
   * review. A queued notice is dropped at
   * dispatch time when the switch turned off, the session is no longer the
   * attached one, or the interruption was answered in the meantime.
   */
  const announceInterruption = createInterruptionAnnouncer({
    notifier: taskNotifier,
    settings: () => notificationSettings,
    alertsEnabled: () => notificationAlertsEnabled(notificationSettings, process.stdout.isTTY === true, getTerminalFocused()),
    platform: process.platform,
    sessionId: () => rawChannel.sessionRef.sessionId,
    ownerCurrent: () => channelOwnerCurrent(rawChannel),
    pluginManager: () => pluginManagerOf(ctx),
    toast: showWindowsToast,
    jumpback: jumpBack,
  })
  /**
   * Announce a pending approval: the shared interruption seam with the
   * session/tool/reason body (`approvalNotificationMessage`). Called once per
   * parked request - a queued prompt still needs its decision, so nothing is
   * deduplicated.
   * @param notice - The attached session's title, the gated tool, the asker's
   * reason and the backend that owns the session.
   * @param stillWaiting - Whether that approval is still parked, read again
   * before the native transport dispatches.
   */
  const announceApproval = (notice: ApprovalNotice, stillWaiting: () => boolean): void => {
    announceInterruption(
      t('approval-notification'),
      approvalNotificationMessage(notice.sessionTitle, notice.toolName, notice.reason),
      notice.backendId,
      { stillWaiting },
    )
  }
  // /restart handoff diagnosis: the replacement process is marked by env and
  // logs its boot progress to ~/.dsh-tui/restart.log (ordinary launches stay
  // silent). First line lands before anything in this function can throw.
  if (process.env.DSH_TUI_RESTART_CHILD === '1') {
    logRestartEvent('boot: plugin apply', {
      stdoutTty: process.stdout.isTTY === true,
      stdinTty: process.stdin.isTTY === true,
      stderrTty: process.stderr.isTTY === true,
    })
    // Field evidence (2026-08-24): the restarted TUI mounts but takes no
    // input, and the terminal's DA reply surfaced on PS's prompt line in an
    // earlier attempt — meaning NO process was reading console input. Probe
    // whether THIS process's stdin pump ever sees bytes: wrap read()
    // transparently (delegates; purely observational) and sample the pump
    // state, so the log distinguishes "bytes never arrive" (console-level
    // theft/mode) from "bytes arrive but the UI ignores them".
    const probedStdin = process.stdin as NodeJS.ReadStream & { isRaw?: boolean }
    const originalRead = probedStdin.read.bind(probedStdin)
    let loggedChunks = 0
    probedStdin.read = ((...args: Parameters<typeof originalRead>) => {
      const chunk = originalRead(...args)
      if (chunk !== null && chunk !== '' && loggedChunks < 12) {
        loggedChunks += 1
        const text = String(chunk)
        logRestartEvent('boot: stdin chunk arrived', {
          bytes: text.length,
          preview: text.slice(0, 24).replace(/[^\x20-\x7e]/g, '.'),
        })
      }
      return chunk
    }) as typeof originalRead
    const sampleStdinState = (label: string): void => {
      logRestartEvent(`boot: ${label}`, {
        isRaw: probedStdin.isRaw === true,
        readableListeners: probedStdin.listenerCount('readable'),
        dataListeners: probedStdin.listenerCount('data'),
        paused: probedStdin.isPaused,
        buffered: probedStdin.readableLength,
        chunksSeen: loggedChunks,
      })
    }
    sampleStdinState('stdin state at plugin apply')
    let pendingSamples = 0
    const sampleAt = (delayMs: number, label: string): void => {
      pendingSamples += 1
      const timer = setTimeout(() => {
        pendingSamples -= 1
        sampleStdinState(label)
      }, delayMs)
      timer.unref?.()
    }
    sampleAt(2000, 'stdin state +2s')
    sampleAt(5000, 'stdin state +5s')
    sampleAt(12000, 'stdin state +12s')
  }
  const hostMode = resolveTuiHostMode()
  if (hostMode === 'invalid-explicit-launch') {
    if (process.env.DSH_TUI_RESTART_CHILD === '1') {
      logRestartEvent('boot: TTY gate failed - stdout is not a TTY')
    }
    throw new Error('dsh-tui requires an interactive terminal (stdout must be a TTY).')
  }
  if (hostMode === 'headless-host') {
    // Web / Tauri / GUI hosts load the plugin from the profile without being
    // a dsh-tui frontend (stdout is a pipe or null). Mounting a TUI there
    // would fail the whole composition, so skip quietly and let the host
    // boot. The launcher marker above keeps explicit `dsh-tui` launches
    // failing loudly instead of silently producing no UI.
    ctx.logger.info(
      'dsh-tui: non-interactive host detected (stdout is not a TTY); skipping the TUI frontend',
    )
    return
  }

  // Validate settings before creating an agent or taking over the terminal.
  const tuiSettingsNs = resolveSettingsNamespace(configOwner, Config) as SettingsNamespace

  // Register before agent creation so its first checkpoint includes web list metadata.
  attachSessionListMetadata(ctx)
  // The TUI's own settings layer (~/.dsh-tui/settings.json): the same
  // document on every kernel and entry. Other namespaces still go
  // to the host's settings service (absent in the standalone entry).
  const tuiSettings = createTuiSettingsService({
    ns: tuiSettingsNs,
    profile: resolveDshProfileName() ?? runtimeOptions.profile ?? 'dsh-tui',
    keys: EDITABLE_CONFIG_KEYS as readonly string[],
    delegate: () => ctx.get('settings') as DelegateSettings | undefined,
    // Explicit `Config.recap` (cordis.yml / --config) is a deployment-config
    // fallback; saved file/profile values still win field-by-field.
    ...(config.recap === undefined ? {} : { fallback: { recap: config.recap } }),
  })

  // The in-process DSH kernel's screen mounts before DSH has composed: what
  // needs DSH's services runs later, in `attachDsh`.
  const entrySlot = runtimeOptions.entrySlot
  const dshInEntry = entrySlot?.dsh === true
  const localReason = runtimeOptions.localReason
  const recoveryOnly = dshInEntry && localReason !== undefined
  let startupRowPreset: string | undefined

  // Modern hosts own a declarative registry; old hosts discover directories.
  // A modern bundle failure must not silently fall back to obsolete files.
  const installPresets = async (presetCtx: Context): Promise<void> => {
    try {
      for (const result of retireRemovedPackagedPresets()) {
        if (result.status === 'retired') {
          presetCtx.logger.info(`dsh-tui: moved retired packaged preset "${result.id}" to ${result.path}`)
        }
      }
    } catch (error) {
      presetCtx.logger.warn(`dsh-tui: unable to retire removed packaged presets (${error instanceof Error ? error.message : String(error)})`)
    }
    const priorityId = presetOverrideFromEnv() ?? readPresetPref() ?? startupRowPreset ?? config.preset
    if (!await registerBundledPresets(presetCtx, { priorityId, deferRest: true })) try {
      for (const result of ensurePackagedPresets()) {
        if (result.status === 'conflict') {
          presetCtx.logger.warn(
            `dsh-tui: packaged preset "${result.id}" was not installed because an unmanaged preset already uses that id`,
          )
        }
      }
    } catch (error) {
      // A read-only home must not make the whole terminal unusable; the other
      // official and user presets remain available.
      presetCtx.logger.warn(`dsh-tui: unable to install packaged presets (${error instanceof Error ? error.message : String(error)})`)
    }
  }
  if (!dshInEntry && localReason === undefined) await installPresets(ctx)

  // UI language resolution: DSH_TUI_LANG env var wins, then the
  // settings.yaml `dsh-tui.lang` user layer (applied once the settings
  // namespace registers below), then cordis.yml `lang`, then the
  // persisted `/lang` choice, then `zh`. Must settle before the first
  // render so every module resolves strings in the same language.
  const envLang = process.env.DSH_TUI_LANG
  setLang(isLang(envLang) ? envLang : isLang(config.lang) ? config.lang : resolveStartupLang())

  // /update restart verification: the pre-update process stamps the version
  // it was leaving behind; if the freshly loaded one is not newer, the
  // package manager "succeeded" without actually moving the version (mirror
  // lag, cached manifest, wrong profile). Say so instead of silently
  // pretending the update landed.
  {
    const updatedFrom = process.env.DSH_TUI_UPDATED_FROM
    const updatedDshFrom = process.env.DSH_TUI_UPDATED_DSH_FROM
    const launcherAbsent = process.env.DSH_TUI_LAUNCHER_ABSENT !== undefined
    // Assigning undefined would stringify to "undefined" and leak the marker
    // into every child process; remove them for real.
    if (updatedFrom !== undefined) delete process.env.DSH_TUI_UPDATED_FROM
    if (updatedDshFrom !== undefined) delete process.env.DSH_TUI_UPDATED_DSH_FROM
    if (launcherAbsent) delete process.env.DSH_TUI_LAUNCHER_ABSENT
    if (updatedFrom !== undefined) {
      const now = installedTuiVersion()
      if (now === undefined || !isVersionNewer(now, updatedFrom)) {
        ctx.logger.warn(
          `dsh-tui: /update restarted but the version did not advance (still ${now ?? 'unknown'}, was ${updatedFrom})`,
        )
        if (process.stderr.isTTY) {
          process.stderr.write(
            `\ndsh-tui: 更新后版本未变化（仍为 ${now ?? 'unknown'}，原为 ${updatedFrom}）；` +
              `可能是镜像 registry 未同步，请稍后重试或检查 registry 配置。\n`,
          )
        }
      }
    }
    // Engine counterpart (#1844 §3.6): the engine step reports its own stamp,
    // so a "TUI already latest, engine-only" update is checked against the
    // engine instead of tripping the TUI version-advance warning above.
    if (updatedDshFrom !== undefined) {
      const engine = installedKernelVersion()
      if (engine === undefined || !isVersionNewer(engine, updatedDshFrom)) {
        ctx.logger.warn(
          `dsh-tui: /update restarted but the dsh engine did not advance (still ${engine ?? 'unknown'}, was ${updatedDshFrom})`,
        )
        if (process.stderr.isTTY) {
          process.stderr.write(
            `\n${t('update-engine-not-advanced', {
              now: engine ?? 'unknown',
              from: updatedDshFrom,
              command: 'dsh-tui update',
            })}\n`,
          )
        }
      }
    }
    if ((updatedFrom !== undefined || updatedDshFrom !== undefined) && process.stderr.isTTY) {
      // Launcher alignment bridge (0.8.3): the profile copy was just
      // replaced; a globally installed `dsh-tui` launcher is a separate copy
      // that keeps its old version. Launchers >=0.8.3 export
      // DSH_TUI_LAUNCHER_VERSION so we can tell whether the outer launcher
      // lags the freshly installed profile. Both stamps exist only on the
      // replacement process immediately after /update.
      const launcherVersion = process.env.DSH_TUI_LAUNCHER_VERSION
      if (launcherVersion === undefined) {
        // A `dsh --profile` boot has no launcher to align at all, and plan
        // §3.5 asks for no warning there: the update that just ran resolved no
        // launcher and left a one-shot marker. An engine-only update stays
        // silent unless a launcher actually reported itself; a TUI-only update
        // through an older shim (version marker, no path) still warns.
        if (updatedFrom !== undefined && !launcherAbsent) {
          process.stderr.write(`\n[dsh-tui] ${t('update-launcher-align-unknown', { version: installedTuiVersion() ?? 'unknown' })}\n`)
        }
      } else {
        const profileVersion = installedTuiVersion()
        if (profileVersion !== undefined && isVersionNewer(profileVersion, launcherVersion)) {
          process.stderr.write(
            `\n[dsh-tui] ${t('update-launcher-outdated', { profile: profileVersion, launcher: launcherVersion })}\n`,
          )
        }
      }
    }
  }

  // The questionnaire store every backend's questions park in (a non-DSH
  // session's `question.request` events too); Chat renders it.
  const questionStore = new QuestionStore(adapterRuntimeFor(ctx))
  bindQuestionStore(ctx, questionStore)
  // One store, one teardown effect on both API lines. The compatibility
  // adapter binds either registration to this Cordis fiber; this separate
  // effect rejects asks still parked in the UI during teardown.
  ctx.effect(() => () => questionStore.rejectAll())
  // A waiting question is an interruption like a parked approval: announce it
  // through the same notifier so a user who stepped away sees that the
  // session needs an answer. The store calls this once per ask batch (a queued
  // one included) and already swallows callback throws; the catch here only
  // keeps a composition mistake visible in the debug log.
  questionStore.setOnAsk(request => {
    // The guard and the title mapping are one production decision: the notice
    // drops a subagent's ask and another in-process session's ask (the legacy
    // provider path receives every agent's question), while plan reviews stay
    // for the later change.
    const notice = waitingQuestionNotice(request, channel.agentId)
    if (notice === undefined) return
    try {
      // Pure passthrough: the notice decides the plan-review opt-out, so this
      // callback must not infer it back from the title.
      announceInterruption(t(notice.titleKey), notice.message, rawChannel.sessionRef.backendId, {
        yieldToExternal: notice.yieldToExternal,
        stillWaiting: () => questionStore.hasPendingRequest(request),
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      logForDebugging(`question notification failed (${detail})`)
    }
  })
  // DSH user-interaction seam: the model's ask_user_question tool parks on
  // the userQuestions service until a UI answerer responds. Mount the
  // service when the composition doesn't (the official dsh-base
  // user-interaction config row does; a bare plugin mount creates it on
  // this context), then expose the model-facing tool before resolving the
  // agent so per-step assembly includes ask_user_question. rc.2's provider
  // seat is registered below; the 0.1.2 line's agent-aware waterfall needs the
  // channel owner and is therefore registered immediately after the channel
  // is created. Optional-service access goes through `ctx.get`, not the
  // inject proxy. The in-process DSH kernel mounts these from its dsh-tui row
  // once DSH has composed: mounting them on the entry's root first would
  // take the `userQuestions` seat the profile's own row registers.
  const mountDshQuestionSeams = (dshCtx: Context): {
    readonly registration: ReturnType<typeof prepareQuestionAnswerer>
    readonly notice: string | undefined
  } => {
    const userQuestions = dshCtx.get('userQuestions') ?? new UserQuestionService(dshCtx)
    dshCtx.plugin(toolAskUser)
    // The host-level tool mount above is intentional for the TUI and for user
    // presets, but the official Minimal preset excludes questionnaires.
    // Filter that preset's host-layer additions
    // (and its create_worktree carve-out, presets.ts) at the final assembly
    // boundary. Reading the session on every assembly also
    // makes blank-session /preset switches and resumed sessions behave correctly.
    // Agent Teams is decided at the same boundary: presets keep their legacy
    // delegation rows, and a request that carries `spawn_teammate` drops
    // `subagent` / `subagent_fork` (team-mode.ts), so a team bundle switched
    // at run time reaches the sessions already running.
    // 0.2.2 presentations have no tool declarations: tool-scope.ts owns those
    // restrictions and these shape-based filters keep only the section half.
    // Old hosts still carry tools here and must retain the same safety filters.
    dshCtx.on('system-prompt/assemble', async (_assembly, context, next) => {
      const assembled = await next()
      const presetId = context.agent === undefined ? undefined : runningPresetOf(context.agent.session)
      // Chat's native allowlist hides session search, while a host-mounted
      // bundle still contributes its guidance. Honor custom roots that allow it.
      const hideSessionSearch = presetId === 'chat' && !toolOffered(dshCtx.get('tools'), 'session_search', context.agent)
      return filterMinimalPresetTools(filterTeamReplacedTools(assembled), presetId, hideSessionSearch)
    })
    // `/debug-prompt` snapshots the final provider-neutral request at the
    // llm/stream boundary, after every prompt and tool contributor has run.
    registerPromptDebug(dshCtx)
    // API selection and registration live behind one adapter boundary. The UI
    // bootstrap only translates a legacy seat conflict into its visible notice.
    const registration = prepareQuestionAnswerer(dshCtx, userQuestions, questionStore)
    const seatDecision = registration.kind === 'legacy' ? registration.yieldDecision : undefined
    let notice: string | undefined
    if (seatDecision?.action === 'alert-unverified') {
      dshCtx.logger.error(
        `dsh-tui: user-questions provider seat is held by a component self-reporting as ${seatDecision.incumbentId} ` +
          '(identity not host-verified); this TUI will not register its questionnaire and model questions may be answered by it',
      )
      notice = t('question-provider-occupied-unverified', { id: seatDecision.incumbentId ?? '' })
    } else if (seatDecision?.action === 'alert') {
      const displayId = seatDecision.incumbentId ?? t('question-provider-occupied-unknown')
      dshCtx.logger.error(
        `dsh-tui: user-questions provider seat is held by a non-host component (${displayId}); ` +
          'this TUI will not register its questionnaire and model questions may be answered by it',
      )
      notice = t('question-provider-occupied', { id: displayId })
    }
    return { registration, notice }
  }
  const questionSeams = dshInEntry || localReason !== undefined ? undefined : mountDshQuestionSeams(ctx)
  let questionSeatNotice: string | undefined = questionSeams?.notice

  // Child-process stderr guard (issue #17): MCP servers spawned with an
  // inherited stderr (the MCP SDK's stdio default) write straight to the
  // terminal device from the child process, bypassing the renderer's own
  // stderr patch and corrupting the alt-screen. Take over those spawns and
  // surface their stderr as deduplicated notifications instead. Installed
  // before agent resolution so servers spawned during startup are covered;
  // notices posted before the channel exists are buffered and flushed then.
  const stderrBacklog: Array<[string, { color?: 'error' | 'warning' | 'success'; timeoutMs?: number }?]> = []
  let notifyStderr: ((text: string, options?: { color?: 'error' | 'warning' | 'success'; timeoutMs?: number }) => void) | undefined
  const stderrReporter = createChildStderrReporter((text, options) => {
    if (notifyStderr !== undefined) notifyStderr(text, options)
    else stderrBacklog.push([text, options])
  })
  ctx.effect(() => {
    const restoreSpawn = installChildStderrGuard(line => {
      logForDebugging(`[child-stderr] ${line}`)
      stderrReporter.push(line)
    })
    return () => {
      restoreSpawn()
      stderrReporter.dispose()
    }
  })

  // Config-only route: resolveAgent applies the persisted `/model`
  // preference on CREATE only — a resumed session keeps the route its own
  // log records (last request/header), matching the preset rule.
  const configuredRoute = {
    provider: config.provider,
    model: config.model,
  }
  // Atomic route resolution (issue #67): the persisted `/model` choice — the
  // route the last session ran — wins whole; else a complete cordis.yml route
  // wins whole as the deployment DEFAULT (it decides the first run, never a
  // later one); else Harness's provider-neutral agent-default-model
  // selection. The local DeepSeek pair remains the final fallback for bare
  // embedders without that service. This lets optional provider bundles supply
  // the same default to Web and TUI without patching this front door by name.
  const { startupRoute, deploymentRoute } = startupRoutes(ctx, configuredRoute)
  // Session cwd (issue #96): explicit cordis.yml `cwd` wins; otherwise the
  // git worktree root containing the launch directory (the launch directory
  // itself outside any worktree), so `@` completion and mention expansion
  // see the repository, not an arbitrary launch subdirectory. Resolved ONCE
  // here — the agent meta and the channel must agree.
  const requestedWorkspace = config.workspace ?? process.env.DSH_TUI_WORKSPACE_TARGET
  // `dsh-tui path1 path2 ...`: extra folders extend the workspace at `path1`.
  // Read once and remove from the environment so `/restart` and child
  // processes cannot re-apply the launch list over folders edited later.
  const extraWorkspacesRaw = process.env[WORKSPACE_EXTRA_DIRECTORIES_ENV]
  delete process.env[WORKSPACE_EXTRA_DIRECTORIES_ENV]
  // Degraded boot (issue #183): a stale bundle patch without the
  // dsh-tui-workspaces row leaves the service unmounted; resolve startup
  // targets through the local-only runtime (provider URIs then fail loud
  // below instead of crashing on an undefined service). A profile launch
  // without the service means the patch came from an older dsh-tui copy
  // than the running code — warn once so the skew is diagnosable. Bare
  // embedders (no --profile) take the same fallback by design, silently.
  const mountedWorkspaceService = getHostWorkspaceRuntime(ctx.get('tuiWorkspaces'))
  if (mountedWorkspaceService === undefined && resolveDshProfileName() !== undefined) {
    ctx.logger.warn(
      'dsh-tui: tuiWorkspaces service is not mounted; /workspace runs with the local-only fallback. ' +
      'The bundle patch is older than the installed dsh-tui package — update the globally installed dsh-tui launcher to match the profile (issue #183).',
    )
  }
  const workspaceService = mountedWorkspaceService ?? createLocalWorkspaceRuntime()
  // Same skew guard for the plugin-scene registry (dsh-tui-scenes row): the
  // channel degrades to never opening scenes when the service is absent, so
  // say why on profile launches — a plugin's open() otherwise fails with only
  // its own warn to go on.
  if (ctx.get('tuiScenes') === undefined && resolveDshProfileName() !== undefined) {
    ctx.logger.warn(
      'dsh-tui: tuiScenes service is not mounted; plugin scenes will never open. ' +
      'The bundle patch is older than the installed dsh-tui package — update the globally installed dsh-tui launcher to match the profile (issue #183).',
    )
  }
  // Same skew guard for the side-panel registry (dsh-tui-panels row): the
  // tuiPanels runtime is what admits plugin panels into the PanelStore, so
  // register() warns and returns undefined for every plugin when the row is
  // absent — say why on profile launches.
  if (ctx.get('tuiPanels') === undefined && resolveDshProfileName() !== undefined) {
    ctx.logger.warn(
      'dsh-tui: tuiPanels service is not mounted; plugin side panels will never register. ' +
      'The bundle patch is older than the installed dsh-tui package — update the globally installed dsh-tui launcher to match the profile (issue #183).',
    )
  }
  // Same skew guard for the plugin-UI services (dsh-tui-extensions row):
  // managed dialogs park unanswered, status contributions never render,
  // shortcuts never match, custom-entry renderers stay invisible, and runtime
  // themes stay out of the picker when the row is absent — say why on profile
  // launches. The static JSON theme path remains available without this row.
  const themeHost = getHostThemes(ctx.get('tuiThemes') as TuiThemeRuntime | undefined)
  if ((ctx.get('tuiDialogs') === undefined || themeHost === undefined) && resolveDshProfileName() !== undefined) {
    ctx.logger.warn(
      'dsh-tui: tuiDialogs/tuiStatus/tuiShortcuts/tuiRenderers/tuiThemes services are not mounted; plugin dialogs, status contributions, shortcuts, custom-entry renderers and runtime themes are off. ' +
      'Static ~/.dsh-tui/themes JSON remains available. The bundle patch is older than the installed dsh-tui package — update the globally installed dsh-tui launcher to match the profile (issue #183).',
    )
  }
  // Same skew guard for the plugin-host row (dsh-tui-plugin-host): without
  // it there is no runtime generation id, no unified grant store service,
  // and no Host Descriptor — plugin interop surfaces degrade silently
  // otherwise. The D-7 decision gate does NOT depend on this row (the
  // channel installs its own), so interception gating stays intact either
  // way — what breaks is everything that rides on tuiPluginHost.
  if (ctx.get('tuiPluginHost') === undefined && resolveDshProfileName() !== undefined) {
    ctx.logger.warn(
      'dsh-tui: tuiPluginHost service is not mounted; plugin grant store, runtime generation and Host Descriptor are unavailable. ' +
      'The bundle patch is older than the installed dsh-tui package — update the globally installed dsh-tui launcher to match the profile (issue #183).',
    )
  }
  // Admit third-party activations from their package-root `dsh-plugin.json`.
  armAdmissionLoader(ctx)
  // Stage D-1: the backends installed bundles declare join the registry *here*,
  // before anything below parses a backend choice (`parseBackendChoice` reads the
  // registry for membership, so an id registered later reads as unknown: dsh plus a
  // warning). Synchronous on purpose — a bundle's own rows are composed after this
  // one, so waiting for them would be waiting past the parse. This is the caller
  // notes 0009's "Wired (W-2)" section was still missing.
  assembleBackendsFromProfile(ctx)
  // The in-process DSH kernel mounts before the profile's workspace providers
  // exist: a provider URI resolves in `attachDsh`, and an unresolvable one
  // fails the startup session there instead of the mount.
  const initialWorkspace = requestedWorkspace === undefined
    ? undefined
    : await workspaceService.resolve(requestedWorkspace)
  if (requestedWorkspace !== undefined && initialWorkspace === undefined && !dshInEntry) {
    throw new Error(unsupportedWorkspaceTarget(requestedWorkspace))
  }
  const sessionCwd = initialWorkspace?.cwd ?? resolveSessionCwd(config.cwd)
  const meta = { cwd: sessionCwd }
  // Launch-time resume target: the env handoff (launchers like naive-dsh) wins;
  // `dsh --profile tui` forwards `--resume` verbatim instead, so fall back to
  // the same app-argv snapshot as the initial prompt. Raw process.argv also
  // contains the DSH launcher's own -- and is only a legacy embedder fallback.
  const cmdlineArgs = cmdlineArgsOf(ctx)
  // The raw request, deliberately self-contained: `scripts/verify-startup-argv.mjs`
  // replays this very statement (picked out of the compiled `apply` by name) to check
  // the launcher's argv interception end to end, so it has to stay computable from
  // `config` and `cmdlineArgs` alone. Whether the target may actually be used is
  // decided further down, once the backend this boot lands on is known.
  const launchSessionId = config.sessionId ?? resumeTargetFromArgv(cmdlineArgs ?? process.argv.slice(2))
  // The session's backend (Config `backend`, `dsh-tui --backend`). A non-DSH
  // backend opens its own session here and skips everything DSH-specific
  // below (preset composition, route validation, workspace ownership, the
  // approval answerer); the DSH path is unchanged.
  // The `backend` row reads DSH_TUI_BACKEND (`dsh-tui --backend`), but a
  // launcher whose bundle patch predates that row (the issue #183 copy skew)
  // never passes it — so the variable is also read here, below the config.
  // Priority: an explicit Config row or env var always wins; then the
  // launchpad kernel selector's memory (kernel.json — written only by the
  // selector, never by boot); else dsh. An INVALID env value still means dsh
  // (the warning below says exactly that), never the memory.
  const rawBackend = process.env.DSH_TUI_BACKEND
  // A kernel switch (restartTui's backend option) and the launcher's crash
  // retry set this so the boot lands on the chosen kernel even when a Config
  // row pins the other one. Deleted right away so no child inherits it; an
  // invalid value is ignored.
  const handoffBackendRaw = process.env[KERNEL_SWITCH_HANDOFF_ENV]
  if (handoffBackendRaw !== undefined) delete process.env[KERNEL_SWITCH_HANDOFF_ENV]
  const handoffBackend = parseBackendChoice(handoffBackendRaw)
  // Fullscreen kernel switch: the old process spawned this one with an ACK
  // pipe on fd 3 and the alternate screen still open (see handoffAck.ts).
  const handoffAck = beginHandoffAck()
  if (handoffAck !== undefined) {
    logRestartEvent('handoff/boot: ack armed', { attemptId: handoffAttemptId() ?? '' })
  }
  // Every source is parsed in two stages (P0 D1): syntax first, then the
  // registry. An id that is syntactically valid but not installed must behave
  // exactly like an unknown value did before the set was open — dsh plus a
  // warning, never a crashed boot. `envKnown` carries that into the resolver for
  // the one source that arrives raw; the other three are parsed above/beside.
  const configuredBackend = parseBackendChoice(config.backend)
  const rememberedBackend = readKernelPrefs().backend
  const entryKernel = runtimeOptions.entryKernel
  const backendChoice: KernelBackendId = entryKernel ?? (dshInEntry ? DSH_BACKEND_ID : resolveRememberedBackend({
    ...(handoffBackend === undefined ? {} : { handoff: handoffBackend }),
    configured: configuredBackend,
    envRaw: rawBackend,
    envKnown: isRegisteredBackend,
    memory: isRegisteredBackend(rememberedBackend) ? rememberedBackend : undefined,
  }))
  const rawBackendGiven = rawBackend === undefined ? '' : rawBackend.trim()
  // Additional workspace folders only apply to DSH 0.4.0+ workspace
  // environments. Validate explicit launch folders once the kernel is known:
  // a bad path fails the DSH boot loudly, while non-DSH backends keep their
  // main folder and report the ignored folders without blocking.
  const parsedExtraWorkspaces = parseWorkspaceExtraDirectories(extraWorkspacesRaw)
  let launchExtraWorkspaces: readonly string[] | undefined
  // Mutable holder: the notice may be produced during startup or later by the
  // in-process DSH row's attach, and flushed once the channel can show it.
  const workspaceExtrasNotice: { text?: string } = {}
  if (extraWorkspacesRaw !== undefined && extraWorkspacesRaw.trim() !== '') {
    const extraLabel = parsedExtraWorkspaces.values.length > 0
      ? parsedExtraWorkspaces.values.join(', ')
      : extraWorkspacesRaw
    if (backendChoice !== 'dsh') {
      workspaceExtrasNotice.text = t('workspace-extras-ignored', { dirs: extraLabel })
      ctx.logger.warn(`dsh-tui: ${workspaceExtrasNotice.text} (backend ${backendLabel(backendChoice)})`)
    } else if (parsedExtraWorkspaces.error !== undefined) {
      throw new Error(t('workspace-extras-invalid-env', { err: parsedExtraWorkspaces.error }))
    } else if (parsedExtraWorkspaces.values.length > 0) {
      if (requestedWorkspace === undefined) {
        workspaceExtrasNotice.text = t('workspace-extras-no-main', { dirs: extraLabel })
        ctx.logger.warn(`dsh-tui: ${workspaceExtrasNotice.text}`)
      } else {
        launchExtraWorkspaces = validateWorkspaceExtraDirectories(parsedExtraWorkspaces.values)
      }
    }
  }
  // The launcher marks a *derived* resume target with the backend it read it from
  // (RESUME_BACKEND_ENV); a target the user placed carries no mark. Read and
  // deleted right away, like the kernel handoff above, so no child inherits it.
  // The mark is parsed with the syntax gate alone: the source is typically a
  // backend that is NOT registered here, which is the whole reason to check.
  // A marked target belongs to that one backend, and this boot may have landed
  // elsewhere — an uninstalled plugin id falls back to dsh (P0 D1), an unset
  // DSH_TUI_BACKEND follows the remembered kernel instead. Handing it over either
  // fails or resumes an unrelated session that happens to share the id, so it is
  // revoked rather than carried across (PR #1380 review R2) — and a revocation is
  // a refusal, not a cold start (roadmap §6 item 11, B-2a).
  const resumeBackendRaw = process.env[RESUME_BACKEND_ENV]
  if (resumeBackendRaw !== undefined) delete process.env[RESUME_BACKEND_ENV]
  // A safe-mode retry carries a licence to survive a revoked target (the launcher
  // sets RESUME_RETRY_ENV; see resolveResumeTarget). Read and deleted right away,
  // like the mark above: no child may inherit it.
  const resumeRetry = process.env[RESUME_RETRY_ENV] !== undefined
  delete process.env[RESUME_RETRY_ENV]
  const resumeTarget = resolveResumeTarget({
    sessionId: launchSessionId,
    sourceBackend: parseBackendId(resumeBackendRaw),
    backendChoice,
    retry: resumeRetry,
  })
  const effectiveSessionId = resumeTarget.kind === 'usable' ? resumeTarget.sessionId : undefined
  if (recoveryOnly && effectiveSessionId !== undefined) throw new Error(t('host-dsh-unavailable', { reason: localReason.message }))
  // The non-DSH path below opens `backendChoice`'s own session — a revoked target
  // must not reach it either.
  const configuredSessionId = resumeTarget.kind === 'revoked' ? undefined : config.sessionId
  // Safe-mode retries replay the original argv. Revocation must also remove its
  // resume flags, or either startup path can reopen the replacement backend's
  // own last session after promising a cold start. Prompt parsing keeps raw argv.
  const startupArgv = resumeTarget.kind === 'revoked'
    ? stripResumeArgs(cmdlineArgs ?? process.argv.slice(2))
    : cmdlineArgs ?? process.argv.slice(2)
  if (resumeTarget.kind === 'revoked') {
    // Fail closed (roadmap §6 item 11): the target belongs to another backend, so
    // this boot neither carries it over nor quietly starts a session nobody asked
    // for. A fatal refusal is thrown into the startup funnel, which reports it on
    // stderr and exits non-zero after restoring the terminal; the only tolerated
    // case is the safe-mode retry, whose target comes from last-run.json and whose
    // failure would close the user's last way back (RESUME_RETRY_ENV).
    // The advice must be executable (PR #1449 review R2): when the source backend
    // is not registered here, `--backend <from> --resume` would hit this same
    // refusal, so that branch says the backend is unavailable instead. The other
    // branch names the id (`kernelId`), never the display label — `--backend`
    // takes an id.
    const refusalKey = !resumeTarget.fatal
      ? 'resume-target-revoked-retry'
      : isRegisteredBackend(resumeTarget.from) ? 'resume-target-revoked' : 'resume-target-revoked-uninstalled'
    const refusal = t(refusalKey, {
      from: resumeTarget.from,
      kernel: backendLabel(backendChoice),
      kernelId: backendChoice,
    })
    if (resumeTarget.fatal) throw new Error(refusal)
    ctx.logger.warn(refusal)
  }
  // Config and handoff outrank env: an ignored env value cannot invalidate the
  // selected backend's resume target or claim that this boot fell back to DSH.
  if (handoffBackend === undefined && configuredBackend === undefined
    && rawBackendGiven !== '' && !isRegisteredBackend(rawBackendGiven.toLowerCase())) {
    // Two cases, two sentences: a typo is not an uninstalled plugin (P0 D1).
    const installed = listBackends().map(entry => entry.manifest.id).join(', ')
    // The plain fallback (no resume request) keeps P0 D1's shape: dsh plus a
    // warning, exit code 0. With a resume target in hand it must not: dsh would
    // be asked to open an id that belongs to the backend the user named, which
    // either fails or resumes a session of another backend (roadmap §6 item 11).
    // Nothing is resumed, nothing is created — the boot stops here instead.
    if (effectiveSessionId !== undefined) {
      throw new Error(t('resume-backend-unavailable', {
        backend: rawBackendGiven,
        session: effectiveSessionId,
        installed,
      }))
    }
    ctx.logger.warn(isBackendIdSyntax(rawBackendGiven)
      ? `dsh-tui: DSH_TUI_BACKEND="${rawBackend}" names no installed backend (registered: ${installed}); starting on dsh`
      : `dsh-tui: DSH_TUI_BACKEND="${rawBackend}" is not a valid backend id (lowercase letters, digits and dashes); starting on dsh`)
  }
  /**
   * Whether a Config row or DSH_TUI_BACKEND overrides the selector's
   * remembered kernel. The selector then says so: a switch still restarts
   * onto the chosen kernel, but the next plain launch follows the override.
   * Only a registered Config choice pins: the schema keeps syntactically
   * valid but uninstalled ids too, which must not prevent a memory fallback.
   */
  const backendPinned = configuredBackend !== undefined
    || (rawBackend !== undefined && rawBackend.trim() !== '')
  // A remembered kernel whose backend cannot open (its SDK uninstalled, its
  // session store unreadable, …) must not kill the boot: without an explicit
  // flag or resume target the TUI falls back to DSH and says so — the wizard
  // in /kernel is then one Enter away from installing what is missing.
  // Explicit choices (flag/Config/handoff) and explicit resume targets keep
  // the hard failure: silently swapping what the user named would be worse.
  let backendStart: Awaited<ReturnType<typeof openBackendStartup>> | undefined
  /** The startup session still opening (`deferBackendOpen`); the channel adopts it. */
  let backendStartup: Promise<{ readonly session: AgentSession; readonly history: readonly AgentEvent[] }> | undefined
  /** Once set, the channel's binding owns the session. */
  let backendStartupAdopted = false
  let backendFallbackNotice: string | undefined
  const deferBackendOpen = runtimeOptions.deferBackendOpen === true
  if (deferBackendOpen && backendChoice === 'dsh' && !dshInEntry) {
    throw new Error('dsh-tui: the standalone entry cannot host the DSH kernel; start it through the profile launcher')
  }
  /** The in-process DSH kernel's startup session: settled by `attachDsh`
   *  (the profile's dsh-tui row) or by a failed composition. */
  let settleDshStartup: { resolve(startup: ChannelStartup): void; reject(error: unknown): void } | undefined
  let dshStartupSettled = false
  const dshStartup = dshInEntry
    ? new Promise<ChannelStartup>((resolve, reject) => {
      settleDshStartup = {
        resolve: startup => { dshStartupSettled = true; resolve(startup) },
        reject: error => { dshStartupSettled = true; reject(error) },
      }
    })
    : undefined
  // A boot that fails before the channel holds the startup must not leak an
  // unhandled rejection.
  dshStartup?.catch(() => undefined)
  if (backendChoice !== 'dsh') {
    try {
      const startupInput = {
        cwd: sessionCwd,
        stderr: (line: string) => {
          logForDebugging(`[${backendChoice}-stderr] ${line}`)
          stderrReporter.push(line)
        },
        ...(configuredSessionId === undefined ? {} : { configuredSessionId }),
        argv: startupArgv,
      }
      // One load per launch, shared by the deferred path (the entry mounts
      // between `prepare` and `start`) and the eager one.
      const backendModule = await loadBackend(backendChoice)
      if (deferBackendOpen) {
        const prepared = await prepareBackendStartup(ctx, backendModule, startupInput)
        const startup = prepared.start().then(opened => ({ session: opened.session, history: opened.initialHistory }))
        backendStartup = startup
        // As for dshStartup above; the effect closes an unadopted session.
        startup.catch(() => undefined)
        ctx.effect(() => () => {
          if (backendStartupAdopted) return
          void startup.then(opened => opened.session.dispose(), () => undefined).catch(() => undefined)
        }, 'dsh-tui deferred backend startup')
        backendStart = { ...prepared, session: createStartingSession(prepared.backendId, sessionCwd), initialHistory: [] }
      } else {
        backendStart = await openBackendStartup(ctx, backendModule, startupInput)
      }
    } catch (error) {
      if (deferBackendOpen || backendPinned || handoffBackend !== undefined || effectiveSessionId !== undefined) throw error
      const reason = error instanceof Error ? error.message : String(error)
      logForDebugging(`dsh-tui: remembered backend "${backendChoice}" failed to open (${reason}); falling back to dsh`)
      backendFallbackNotice = t('kernel-memory-fallback', { name: backendLabel(backendChoice), reason })
    }
  }
  // Resolve a surviving bare request on the backend that actually opened.
  // This also covers a remembered backend whose startup fell back to DSH.
  const bootSessionId = backendStart === undefined
    ? effectiveSessionId ?? resumeTargetFromArgv(startupArgv)
    : backendStart.resumedSessionId
  // The backend session (and its child process) belongs to this fiber until the
  // channel adopts it: a boot that throws before then disposes the fiber's
  // effects, and this one stops the child instead of leaking it. Dispose is
  // idempotent, so the channel's own release later is unaffected.
  if (backendStart !== undefined) {
    ctx.effect(() => () => {
      void backendStart.session.dispose().catch((error: unknown) => {
        logForDebugging(`dsh-tui: backend session dispose failed (${error instanceof Error ? error.message : String(error)})`)
      })
    }, 'dsh-tui backend startup session')
  }
  // A non-DSH session's permission prompts park in the shared store the
  // approval panel renders; its questions share the DSH questionnaire store.
  // Teardown withdraws whatever is still parked.
  const backendPermissions = backendStart === undefined ? undefined : new PermissionStore()
  if (backendPermissions !== undefined) {
    // A non-DSH session's prompts park in this channel-owned store: there is no
    // background session to filter out, and the session name is read from the
    // channel, not the view (`PermissionRequestView` carries no session id).
    // A subagent's prompt parks for the panel and its session-list badge, but
    // only the attached session's asks belong in a system notification.
    backendPermissions.setOnPark(request => {
      const notice = backendApprovalNotice(request, {
        title: rawChannel.sessionTitle,
        backendId: rawChannel.sessionRef.backendId,
      })
      if (notice === undefined) return
      announceApproval(notice, () => backendPermissions.pending().some(view => view.requestId === request.requestId))
    })
    ctx.effect(() => () => backendPermissions.settleAll())
  }
  const resolved = backendStart !== undefined || dshInEntry
    ? { agent: undefined, handle: undefined, agentPreset: undefined, route: undefined }
    : await resolveAgent(
      ctx,
      bootSessionId,
      configuredRoute,
      startupRoute,
      deploymentRoute,
      meta,
      config.preset,
    )
  let agent: Agent | undefined = resolved.agent
  const { handle, agentPreset, route: createdRoute } = resolved
  // One-shot launch folders: only this boot's startup session consumes them.
  // A `/new` after a failed startup open (and later in-process `/new` or
  // resumes) never replays them.
  let pendingLaunchExtras = launchExtraWorkspaces
  // Workspace ownership is a DSH session-store fact (skipped off DSH).
  // `ctx` here is the context that owns the session: this plugin's, or the
  // dsh-tui row's for the in-process DSH kernel (`attachDsh`).
  const attachWorkspaceOwnership = async (
    ctx: Context,
    agent: Agent,
    launchDirectory: string | null = meta.cwd,
  ): Promise<void> => {
    const launchExtras = pendingLaunchExtras
    pendingLaunchExtras = undefined
    // Opening a persisted TUI session is an explicit ownership action too.
    // Older TUI versions only wrote the Session log, so attaching on every
    // startup repairs those durable-but-ungrouped sessions idempotently.
    //
    // This is ALSO how a workspace enters the rail: `resolveByPath(cwd) ??
    // create(cwd)` mints the durable record for the directory this terminal
    // was launched in, so the session screen lists every directory a TUI has
    // ever started in. The ledger is DSH's own workspace store, so the Web UI
    // reads the same records. There is deliberately no rail-side "add a
    // workspace" control any more: a terminal's launch directory is the whole
    // registration story.
    //
    // A RESUMED session is accounted where its OWN header cwd lives, never
    // where this terminal was launched. The launch directory can be an
    // ANCESTOR of the resumed session's: launching in `~/projects` and
    // resuming a session recorded in `~/projects/app` accounts the same
    // session in both workspaces, and the next boot dies inside
    // `validateStoredState` ("session ... is accounted by both workspace
    // ..."), which leaves `workspaceRegistry` unactivated and the whole TUI
    // pending forever. Ownership must therefore agree with the `cwd:` handed
    // to `createChannel` below, which already prefers the persisted header.
    // Fresh sessions record the startup directory at creation, so the launch
    // directory still registers through them.
    //
    // Folder sync is isolated from attachment: a rejected setResources must
    // not skip account ownership, and it must be a visible warning rather than
    // only a debug log. The resolved startup directory (not the initial
    // shell/cwd guess) is the workspace being synced.
    const outcome = await attachLaunchWorkspaceSession(ctx, {
      sessionId: agent.session.id,
      headerCwd: agent.session.header.cwd,
      fallbackCwd: meta.cwd,
      launchDirectory,
      ...(launchExtras === undefined ? {} : { launchExtras }),
    })
    if (launchExtras !== undefined && launchDirectory !== null) {
      if (outcome.synced === 'unsupported') {
        workspaceExtrasNotice.text ??= t('workspace-extras-ignored', { dirs: launchExtras.join(', ') })
        ctx.logger.warn(`dsh-tui: ${workspaceExtrasNotice.text}`)
      } else if (outcome.synced === 'failed') {
        workspaceExtrasNotice.text ??= t('workspace-extras-sync-failed', {
          dirs: launchExtras.join(', '),
          err: outcome.syncError ?? '',
        })
        ctx.logger.warn(`dsh-tui: ${workspaceExtrasNotice.text}`)
      }
    }
    if (outcome.attachError !== undefined) {
      // The Session is already published and durable, matching Web's partial
      // failure contract. Keep the TUI usable but make the missing ownership
      // loud instead of silently leaving the conversation Ungrouped.
      ctx.logger.warn(
        `dsh-tui: session "${agent.session.id}" workspace attachment failed: ${outcome.attachError}`,
      )
    } else if (!outcome.attached) {
      ctx.logger.warn(
        `dsh-tui: session "${agent.session.id}" has no workspace ownership because workspaceRegistry is not mounted`,
      )
    }
  }
  if (agent !== undefined) await attachWorkspaceOwnership(ctx, agent)

  // Status-line route: the exact route the agent runs with — on create the
  // validated startup resolution, on resume the route the target session's
  // own records carry (a complete cordis.yml pin wins over them).
  const displayRoute = createdRoute ?? startupRoute
  // Read side of the activity projection: filled by the working-activity
  // plugin's unit, read by the status line. Created BEFORE the channel on
  // purpose — `createChannel` binds its agent synchronously while it is still
  // being constructed, and that bind seeds this store (see `seedActivity`
  // below), so a store declared after the channel is still in its temporal
  // dead zone when the first seed arrives and takes the whole boot down with
  // it. One store per process; a composition without the projection service
  // simply leaves it empty. `activity: false` is a static config-time switch
  // (the runtime `/activity` command only changes the preset), so a hidden
  // line attaches nothing at all — no feed, no 500ms tick.
  const activityStore = createActivityStore(ctx, config.activity !== false)
  // Read side of the token meter's `contextPressure` unit: the ONE occupancy
  // source for the footer, the segmented bar, the status commands and the
  // context-low warning. Created unconditionally (unlike the activity store,
  // there is no config gate: hiding the bar must not make the warning or the
  // footer read a stale sample). A composition without the meter leaves it
  // empty and the channel falls back to the last-request sample — as does a
  // non-DSH session, whose id the DSH meter never projects.
  const contextOccupancyStore = createContextOccupancyStore(ctx)
  // Read side of the Agent Teams `agentTeam` projection, for the same TDZ
  // reason; empty unless the profile mounts the team service.
  const teamRosterStore = createTeamRosterStore(ctx)
  // The optional timeline bundle's `timeline` projection and the exec-host
  // `workingDirectoryHost` projection, for the same TDZ reason; both stay
  // empty in a composition that does not mount them.
  const timelineStore = createTimelineStore(ctx)
  const executionHostStore = createExecutionHostStore(ctx)
  // The channel holds a backend session; this DSH one owns the resolved
  // handle (disposed by the binding when a later adoption replaces it).
  let startupSession: AgentSession
  if (backendStart !== undefined) startupSession = backendStart.session
  else if (agent !== undefined) startupSession = createDshSession(ctx, { agent, handle })
  else if (dshInEntry) startupSession = createStartingSession('dsh', sessionCwd)
  else throw new Error('dsh-tui: no startup session was opened')
  // The in-process DSH kernel's route and Config pins from its dsh-tui row,
  // set in `attachDsh` before adoption; the getters below serve them.
  const rowFacts: {
    route?: { readonly provider: string; readonly model: string }
    config?: Pick<Config, 'provider' | 'model' | 'preset' | 'effort' | 'modes' | 'upstreamRetry'>
  } = {}
  /**
   * The in-process DSH kernel's `/new` while no DSH session was adopted (its
   * startup open failed). Installed by `attachDsh`.
   */
  let openDshSession: ((cwd: string) => Promise<AgentSession>) | undefined
  let compositionFailed = false
  /** How the in-process DSH kernel's composition ended: a failing startup open
   *  waits for it, so a failed composition (the root cause) is reported. */
  let settleComposition: (ok: boolean) => void = () => undefined
  const compositionSettled = new Promise<boolean>(resolve => { settleComposition = resolve })
  // Defer importing `./channel/extensions.js` (51 modules) off the first-frame
  // path: standalone placeholder sessions load it in parallel during `attachDsh`,
  // and non-DSH kernels (Claude/Codex) never load it at all.
  type AttachDshExtensionsFn = (core: CoreChannel, dshCtx: Context, native: DshNative, launchOptions: ChannelLaunchOptions) => void
  let dshExtensionsPromise: Promise<{ readonly attachDshExtensions: AttachDshExtensionsFn }> | undefined
  const loadDshExtensions = (): Promise<{ readonly attachDshExtensions: AttachDshExtensionsFn }> => {
    if (dshExtensionsPromise === undefined) {
      dshExtensionsPromise = import('./channel/extensions.js').catch(error => {
        dshExtensionsPromise = undefined
        throw error
      })
    }
    return dshExtensionsPromise
  }
  let loadedAttachDsh: AttachDshExtensionsFn | undefined = startupSession.capabilities.native.dsh === undefined
    ? undefined
    : (await loadDshExtensions()).attachDshExtensions
  const createChannel = (
    channelCtx: Context,
    initial: AgentSession,
    launchOptions: ChannelLaunchOptions,
  ): ChannelState => {
    const owner = createChannelOwner()
    try {
      const core = createCoreChannel(
        cordisChannelHost(channelCtx, launchOptions.settingsService === undefined ? {} : { settings: launchOptions.settingsService }),
        initial,
        launchOptions,
        owner,
      )
      const native = initial.capabilities.native.dsh
      if (native !== undefined) {
        loadedAttachDsh!(core, channelCtx, native, launchOptions)
      } else if (launchOptions.startup !== undefined) {
        core.extendOnAdopt(
          adopted => {
            const dsh = adopted.capabilities.native.dsh
            if (dsh !== undefined) loadedAttachDsh!(core, channelCtx, dsh, launchOptions)
          },
          async adopted => {
            if (adopted.capabilities.native.dsh !== undefined && loadedAttachDsh === undefined) {
              loadedAttachDsh = (await loadDshExtensions()).attachDshExtensions
            }
          },
        )
      }
      if (initial.capabilities.workingActivity !== undefined || launchOptions.startup !== undefined) {
        attachSessionWorkingActivity(core, launchOptions)
      }
      return core.start()
    } catch (error) {
      try { owner.dispose() } catch { /* primary setup error remains authoritative */ }
      throw error
    }
  }
  const rawChannel = createChannel(ctx, startupSession, {
    // The namespace this boot actually registered the settings section under
    // (the Config owner's Loader id; custom ids are supported). Chat and the
    // channel's own settings reads look the section up by it.
    settingsNs: tuiSettingsNs,
    onTaskComplete: preview => {
      if (!shadow) announceTaskCompletion(preview, rawChannel.sessionRef.backendId)
    },
    settingsService: tuiSettings,
    // The backend reports its model with its first turn (`system/init`);
    // until then the status line names the backend.
    get model() { return rowFacts.route?.model ?? (backendStart !== undefined ? backendStart.label : displayRoute.model) },
    ...(backendStart === undefined || backendPermissions === undefined ? {} : {
      backendLabel: backendStart.label,
      openSession: backendStart.open,
      interaction: { permissions: backendPermissions, questions: questionStore },
      // The session browser, /resume, /fork and rewind.
      sessionCatalog: backendStart.catalog,
      sessionPrefs: backendStart.sessionPrefs,
      initialHistory: backendStart.initialHistory,
      resumeCommand: backendStart.resumeCommand,
      ...(backendStartup === undefined ? {} : { startup: backendStartup }),
    }),
    // The in-process DSH kernel: a DSH placeholder until the row's session.
    ...(dshStartup === undefined ? {} : {
      backendLabel: backendLabel('dsh'),
      startup: dshStartup,
      openSession: async target => {
        if (target.kind !== 'create' || openDshSession === undefined) throw new Error(t('new-session-unavailable'))
        return await openDshSession(target.cwd)
      },
    }),
    // The activity projection only pushes on change; read the current value as
    // soon as this session binds so a resumed or reattached session renders its
    // line immediately instead of waiting for the next event.
    seedActivity: session => activityStore.seed(session),
    // A backend-provided working line lands
    // in the SAME store the projection feed fills, so the Chat/StatusLine
    // read side stays one seam for every backend.
    publishActivity: (sessionId, view) => activityStore.update(sessionId, view),
    clearActivity: sessionId => activityStore.clear(sessionId),
    // Same reason as the activity line: the occupancy projection only pushes on
    // change, so a resumed session reads one baseline at bind time.
    contextPressure: contextOccupancyStore,
    seedContextOccupancy: session => contextOccupancyStore.seed(session),
    team: teamRosterStore,
    seedTeam: session => teamRosterStore.seed(session),
    timeline: timelineStore,
    executionHost: executionHostStore,
    // A RESUMED session keeps its persisted header cwd (issue #96 review):
    // pre-upgrade sessions recorded the launch directory, and re-resolving
    // from the current launch directory would split @ expansion / file
    // completion (state.cwd) from the agent's own workspace record. Fresh
    // sessions record sessionCwd at creation, so both agree there.
    // A resumed backend session runs where it was recorded.
    cwd: backendStart?.session.cwd ?? agent?.session.header.cwd ?? sessionCwd,
    get provider() { return rowFacts.route?.provider ?? (backendStart !== undefined ? backendStart.backendId : displayRoute.provider) },
    // Raw cordis.yml route (undefined when unset): the channel's
    // new-session path re-resolves prefs against these, and resume passes
    // only explicit values so the target session's own record wins.
    get configuredModel() { return rowFacts.config === undefined ? config.model : rowFacts.config.model },
    get configuredProvider() { return rowFacts.config === undefined ? config.provider : rowFacts.config.provider },
    // Raw cordis.yml `lang` / `activityFrames`: /reload must not override a
    // static deployment choice with the persisted preference.
    configuredLang: config.lang,
    configuredActivityFrames: config.activityFrames,
    // Read when the DSH extensions attach (the adoption), after the row's
    // facts are in; the display fields below are fixed at the first frame.
    get effort() { return rowFacts.config === undefined ? config.effort : rowFacts.config.effort },
    activity: config.activity,
    // Explicit cordis.yml value (static deployment choice) wins over the
    // runtime `/activity` preference, which wins over the default.
    activityFrames: config.activityFrames ?? readActivityFrames() ?? 'moon8',
    // Static footer preference: cordis.yml `contextBar` (schema default on).
    contextBar: config.contextBar,
    // Same precedence for the agent preset: cordis.yml `preset` over the
    // persisted `/preset` choice; undefined adopts the roster default.
    get configuredPreset() { return rowFacts.config === undefined ? config.preset : rowFacts.config.preset },
    agentPreset,
    // Shift+Tab session-mode cycle (undefined → the built-in default/
    // plan/full cycle in sessionModes.ts).
    get modes() { return rowFacts.config === undefined ? config.modes : rowFacts.config.modes },
    // Edit/Write diff presentation (schema default 'auto'); the /settings
    // screen edits this key live through the dsh-tui namespace.
    diffLayout: config.diffLayout,
    // Upstream auto-retry seeding (cordis.yml upstreamRetry, default on):
    // only an explicit opt-out disables it.
    get upstreamRetry() { return rowFacts.config === undefined ? config.upstreamRetry : rowFacts.config.upstreamRetry },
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
    // 启动种子：与上面各显示偏好同款（设置服务的 boot apply 会再对一次
    // 值，setWhaleGirl 对同值是 no-op，不会多通知）。
    whaleGirl: config.whaleGirl,
    // 开屏大字字体：cordis.yml 这一层的值（未设置时 undefined → 通道归一化成
    // `daily`）；/settings 的改动由 applySplashFont 实时接上。
    splashFont: config.splashFont,
    // 品牌外观（`dsh-tui.brand`）：`auto`（未设置）跟随后端自动切，/settings
    // 的改动由 applyBrand 实时接上（branding.ts 负责解析）。
    brand: config.brand,
  })
  backendStartupAdopted = backendStartup !== undefined
  // Register the live Channel for the adapter Kernel. The Channel driver
  // resolves it lazily from the composition root, so this can be called after
  // the plugin-host Kernel started without requiring a re-mount.
  // Normalize to the composition root: the Kernel and its Channel driver
  // query the registry through the root context, never through this plugin's
  // child activation context.
  const unregisterTuiChannel = registerTuiChannel(compositionRoot(ctx), rawChannel)
  ctx.effect(() => () => { unregisterTuiChannel() })
  const adapterRuntime = adapterRuntimeFor(ctx)
  // Looked up per probe: the plugin-host row can compose after the mount.
  const uiMount = mountChannelUi(ctx, rawChannel, ctx.get('tuiPluginHost'), adapterRuntime.mode, () => ctx.get('tuiPluginHost'))
  const channel = uiMount.channel
  bindChannelCommands(rawChannel, channel)
  // last-run.json for the launcher's crash retry (see writeLastRunRecord):
  // written once here, refreshed by the exit funnel with what is resumable
  // at that point. The kernel-switch branch skips the refresh because the
  // replacement writes its own record when it boots.
  const bootAttemptId = `${process.pid.toString(36)}-${Date.now().toString(36)}`
  /** None before DSH has composed (the in-process DSH kernel) or off DSH. */
  const liveDshAgent = (): Agent | undefined => dshAgentOn(ctx, channel.agentId)
  const refreshLastRunRecord = (): void => {
    if (recoveryOnly) return
    // An observational composition (replay/embedding) is not "the instance the
    // user ran last" — it must not overwrite the interactive record.
    if (adapterRuntime.mode === 'passive-shadow' || adapterRuntime.mode === 'replay-shadow') return
    const resumable = backendStart !== undefined
      ? backendStart.persisted(channel.agentId, channel.rows)
      : isExitResumable({
        pendingCount: channel.pending.length,
        liveAgent: liveDshAgent(),
        startupAgent: agent,
      })
    writeLastRunRecord({
      backendId: backendChoice,
      sessionId: resumable ? channel.agentId : '',
      cwd: sessionCwd,
      attemptId: bootAttemptId,
      pid: process.pid,
    })
  }
  refreshLastRunRecord()
  const shadow = adapterRuntime.mode === 'passive-shadow' || adapterRuntime.mode === 'replay-shadow'
  // Bootstrap notices/prompts are deliberately dropped in observational mode;
  // interactive commands retain rejection semantics through the UI capability.
  const notifyChannel: typeof channel.notify = (text, options) => {
    if (shadow) return () => undefined
    return channel.notify(text, options)
  }
  // The remembered-kernel fallback notice (set during backend startup above)
  // lands once the channel can actually show it.
  if (backendFallbackNotice !== undefined) notifyChannel(backendFallbackNotice, { color: 'warning' })
  // Extra folders ignored by a non-DSH backend, an old host, or without a
  // main target: say so once the channel can show a notice, never block boot.
  if (workspaceExtrasNotice.text !== undefined) {
    notifyChannel(workspaceExtrasNotice.text, { color: 'warning', timeoutMs: 10000 })
    delete workspaceExtrasNotice.text
  }
  // The entry could not use the installed dsh and fell back (this process,
  // or the `dsh --profile` it handed the launch to): say why, once.
  const hostNotice = process.env[HOST_NOTICE_ENV]
  delete process.env[HOST_NOTICE_ENV]
  // The local root already reports the failure on the recovery screen and
  // in the DSH picker row. Do not put it over an unrelated backend's prompt.
  if (localReason === undefined && hostNotice !== undefined && hostNotice !== '') {
    notifyChannel(t('host-dsh-unavailable', { reason: hostNotice }), { color: 'warning', timeoutMs: 10000 })
  }
  const submitChannel: typeof channel.submit = text => {
    if (!shadow) channel.submit(text)
  }
  ctx.effect(() => () => { uiMount.dispose() })
  // Root page-margin store: the PageMargin inset box sits ABOVE Chat, so
  // the channel version bump (which re-renders everything below Chat)
  // cannot drive it. Seed the store from config before the tree mounts;
  // applyDisplay below mirrors every settings change into it live. The
  // mermaid and LaTeX switches ride the same kind of store (Markdown is
  // memoized by content, so no prop reaches the diagram/formula nodes).
  applyPageMargin(config.pageMargin)
  // Side panel (settings `dsh-tui.sidePanel.*`): same reason as pageMargin —
  // the useSidePanel controller reads these module-level stores ABOVE the
  // channel's version bump, so a Ctrl+B toggle re-renders Chat without any
  // session change. applyDisplay below mirrors every settings edit into them.
  applySidePanelSplitEnabled(config.sidePanel?.splitEnabled)
  applySidePanelOpen(config.sidePanel?.open)
  applySidePanelRatio(config.sidePanel?.ratio)
  // The stored value only: `*` (the default) lets the registry supply the
  // plugin panels, so no registration-time merge is needed (issue #1662).
  applySidePanelPanels(config.sidePanel?.panels)
  applyCompanionSkin(config.companion?.skin)
  applyBtwContextTurns(config.btw?.contextTurns)
  applyBtwContextBudget(config.btw?.contextBudget)
  applyMermaidDiagrams(config.mermaidDiagrams)
  applyNerdFontIcons(config.nerdFontIcons)
  applyCodeFrameStyle(config.codeFrameStyle)
  applyMathRendering(resolveMathRendering({}, config))
  applyMathImageScale(config.mathImageScale ?? 'auto')
  applyMathImageBacking(config.mathImageBacking ?? 'transparent')
  applyImageBacking(config.imageBacking ?? 'transparent')
  applyImageTextFallback(config.imageTextFallback)
  // Plugin toasts ride the channel's own notification surface: the runtime
  // already sanitized/rate-limited the delivery, the sink only forwards.
  // Without the extensions row (tuiToast absent) plugin toasts are dropped
  // by the runtime itself — same soft-degrade contract as the other seams.
  // Delivery uses the same owner-bound UI capability as all renderer actions.
  const bindToastSink = (): void => {
    getHostToastStore(ctx.get('tuiToast') as TuiToastRuntime | undefined)?.setSink(delivery => {
      notifyChannel(delivery.text, { color: delivery.color, timeoutMs: delivery.timeoutMs })
    })
  }
  bindToastSink()
  if (questionSeams?.registration.kind === 'waterfall') {
    // Ownership follows the mutable channel; registration cleanup belongs to
    // this Cordis fiber.
    questionSeams.registration.register(channel)
  }
  // Fullscreen layout decision: the settings user layer (edited through the
  // /settings screen) overrides cordis.yml when set. The settings injection
  // below resolves it synchronously when the host settings service is up —
  // i.e. before the tree mounts. `rendererSettingsFrozen` latches at mount: the
  // exit funnel and the AlternateScreen wrap must keep reading the mode this
  // session ACTUALLY runs, never a mid-session edit meant for the next boot
  // (swapping layouts requires re-mounting the whole tree).
  let bootedFullscreen = config.fullscreen === true
  let bootedTerminalImages = lastBootedTerminalImages ?? config.terminalImages ?? true
  // The launchpad boot decision (settings `launchpad`): same
  // restart-to-apply pattern as fullscreen — resolved before the tree mounts
  // from the settings user layer over cordis.yml; a mid-session edit is for
  // the next boot, the running session keeps what it booted with.
  let bootedLaunchpad = config.launchpad !== false
  let rendererSettingsFrozen = false
  const terminalImagesDisabledByEnv = isEnvTruthy(process.env.DSH_TUI_DISABLE_TERMINAL_IMAGES)
  const imageTextFallbackDisabledByEnv = isImageTextFallbackDisabledByEnv()
  // The settings service may come up AFTER this plugin's apply: the cordis
  // This namespace uses the TUI's own synchronous settings.json service on
  // every host. Its registered scope is a sparse user layer: clearing a key
  // inherits the deployment config. File-backed settings apply synchronously
  // below before the first mount.
  ;((settingsCtx: { settings: typeof tuiSettings; effect: Context['effect'] }) => {
    const scope = createSettingsScope<SettingsValue>(configOwner, settingsCtx.settings,
      tuiSettingsNs,
      Schema.object({
        diffLayout: Schema.union(['auto', 'split', 'unified']).default('auto'),
        thinkingFold: Schema.union(['preview', 'full']).default('preview'),
        jobGroupFold: Schema.union(['auto', 'always', 'never']).default('auto'),
        toolBackground: Schema.union(['none', 'subtle', 'strong']).default('none'),
        scrollGutter: Schema.union(['timeline', 'scrollbar', 'hidden']).default('timeline'),
        // Preset names AND custom `NxM` specs (the settings field's parse
        // gate keeps junk out of the user layer; the transform normalizes
        // whatever survives — cordis.yml junk included).
        pageMargin: Schema.transform(
          Schema.string().default('normal'),
          value => normalizePageMargin(value),
        ),
        // No default on purpose (same rule as `fullscreen` below): a schema
        // default here would come back from scope.get()/watch() and shadow
        // an explicit cordis.yml `foldTerminalCommand: true` while the
        // settings user layer is unset — applyDisplay's
        // `?? config.foldTerminalCommand ?? false` already supplies the
        // default and keeps cordis.yml decisive.
        foldTerminalCommand: Schema.boolean(),
        // Same no-default rule as foldTerminalCommand: applyDisplay resolves
        // `?? config.turnUsageRow ?? false` so cordis.yml stays decisive.
        turnUsageRow: Schema.boolean(),
        promptSessionLabel: Schema.boolean().default(false),
        // No schema default (same rule as foldTerminalCommand): applyDisplay
        // resolves `?? config.expandEditor ?? true` so cordis.yml stays
        // decisive while the user layer is unset.
        expandEditor: Schema.boolean(),
        // Same no-default rule: applyDisplay resolves `?? config.smoothStreaming ?? true`.
        smoothStreaming: Schema.boolean(),
        taskNotifications: Schema.union(['off', 'unfocused', 'always']),
        // Must mirror Config's union (`src/dsh-adapter/index.ts`): a method
        // missing here is rejected by /settings and never reaches the runtime.
        notificationMethod: Schema.union(['auto', 'osc9', 'bel', 'windows']),
        // Must mirror Config's `jumpBack` (D1). No default on purpose
        // (D1a): applyDisplay resolves `?? config.jumpBack ?? false`, so an
        // explicit cordis.yml value stays decisive while the user layer is unset.
        jumpBack: Schema.boolean(),
        // Same no-default rule: applyDisplay resolves `?? config.mermaidDiagrams ?? true`.
        mermaidDiagrams: Schema.boolean(),
        // Same no-default rule: applyDisplay resolves `?? config.nerdFontIcons ?? false`.
        nerdFontIcons: Schema.boolean(),
        // Code-frame shape; unset keeps the light rail frame.
        codeFrameStyle: Schema.union(['light', 'full']),
        // Same no-default rule: resolveMathRendering falls back to cordis.yml.
        mathRendering: Schema.union(['auto', 'image', 'unicode', 'source']),
        // Display-formula image size; unset keeps the base (text) scale.
        mathImageScale: Schema.union(['auto', 'large', 'xlarge']),
        // Formula-image backing; unset keeps the transparent default.
        mathImageBacking: Schema.union(['transparent', 'terminal']),
        // Transcript-image backing (photos); unset keeps the transparent default.
        imageBacking: Schema.union(['transparent', 'terminal']),
        // Character-cell transcript thumbnails when graphics are unavailable;
        // unset inherits `config.imageTextFallback ?? true`.
        imageTextFallback: Schema.boolean(),
        // Pre-`mathRendering` user layers; `false` still resolves to `source`.
        latexMath: Schema.boolean(),
        // No default on purpose: unset keeps the boot chain decisive
        // (applyEffortDefault hands `undefined` to channel.setDefaultEffort,
        // which resolves cordis.yml `effort` → effort.json → adapter default).
        effortDefault: Schema.string(),
        statusBar: Schema.object({
          compact: Schema.boolean().default(DEFAULT_STATUS_BAR.compact),
          model: Schema.boolean().default(DEFAULT_STATUS_BAR.model),
          thinking: Schema.boolean().default(DEFAULT_STATUS_BAR.thinking),
          cwd: Schema.boolean().default(DEFAULT_STATUS_BAR.cwd),
          contextUsage: Schema.boolean().default(DEFAULT_STATUS_BAR.contextUsage),
          cache: Schema.boolean().default(DEFAULT_STATUS_BAR.cache),
          cacheScope: Schema.transform(
            Schema.string().default(DEFAULT_STATUS_BAR.cacheScope),
            value => normalizeCacheScope(value),
          ),
          tokens: Schema.boolean().default(DEFAULT_STATUS_BAR.tokens),
          cost: Schema.boolean().default(DEFAULT_STATUS_BAR.cost),
          tps: Schema.boolean().default(DEFAULT_STATUS_BAR.tps),
          gitBranch: Schema.boolean().default(DEFAULT_STATUS_BAR.gitBranch),
          sessionTitle: Schema.boolean().default(DEFAULT_STATUS_BAR.sessionTitle),
          sessionId: Schema.boolean().default(DEFAULT_STATUS_BAR.sessionId),
          goal: Schema.boolean().default(DEFAULT_STATUS_BAR.goal),
          mode: Schema.boolean().default(DEFAULT_STATUS_BAR.mode),
          contextBar: Schema.boolean().default(DEFAULT_STATUS_BAR.contextBar),
          activity: Schema.boolean().default(DEFAULT_STATUS_BAR.activity),
          trajectory: Schema.boolean().default(DEFAULT_STATUS_BAR.trajectory),
          shortcutHint: Schema.boolean().default(DEFAULT_STATUS_BAR.shortcutHint),
          pluginFields: Schema.boolean().default(DEFAULT_STATUS_BAR.pluginFields),
          pluginFieldsOrder: Schema.string().default(DEFAULT_STATUS_BAR.pluginFieldsOrder),
        }).default({ ...DEFAULT_STATUS_BAR }),
        // Side-panel preferences. No schema defaults on purpose (same rule as
        // foldTerminalCommand/expandEditor above): a default here would come
        // back from scope.get()/watch() and shadow an explicit cordis.yml
        // `sidePanel` block while the user layer is unset. applyDisplay
        // resolves `?? config.sidePanel?.x` and the apply* stores normalize
        // undefined to the documented defaults (true / false / 0.68 / the
        // built-in panel trio).
        sidePanel: Schema.object({
          splitEnabled: Schema.boolean(),
          open: Schema.boolean(),
          ratio: Schema.number(),
          panels: Schema.string(),
        }),
        companion: Schema.object({
          skin: Schema.string(),
        }),
        // btw thread-context budgets (settings `btw.*`): no schema defaults
        // (same rule as sidePanel above) — the apply* stores normalize an
        // unset value to 4 turns / 24k chars.
        btw: Schema.object({
          contextTurns: Schema.number(),
          contextBudget: Schema.number(),
        }),
        // Header pixel whale art; on unless settings.yaml says otherwise.
        whale: Schema.boolean().default(true),
        // Idle whale behaviors after the intro settles; on by default —
        // the idle-wakeup gate stays: an explicit `false` keeps the settled
        // header timer-free.
        whaleIdle: Schema.boolean().default(true),
        // Maid portrait instead of the pixel whale in the header splash;
        // off by default — the portrait is static (no idle animation).
        whaleGirl: Schema.boolean().default(false),
        // No schema default (same rule as foldTerminalCommand below): a
        // default here would come back from scope.get()/watch() and shadow an
        // explicit cordis.yml `splashFont` while the user layer is unset.
        // applySplashFont resolves `?? config.splashFont` and normalizes it
        // (undefined → daily), so cordis.yml stays decisive and junk lands on
        // daily.
        splashFont: Schema.string(),
        // 品牌外观：与 splashFont 同规则——用户层不设默认，cordis.yml 保持
        // 决定权；applyBrand 归一化（undefined → auto）。
        brand: Schema.string(),
        // Minimal UI (极简界面, settings key `minimal` — never renamed): strips
        // the header splash, emoji glyphs, and decorative colors; code highlight
        // and tool colors stay. Unrelated to the kernel agent preset `minimal`.
        minimal: Schema.boolean().default(false),
        // No default on purpose: an unset `lang` keeps the field showing
        // the effective language (see the section's format below) and lets
        // cordis.yml / lang.json keep their precedence.
        lang: Schema.union(['zh', 'en']),
        // Same no-default rule: unset keeps cordis.yml's `fullscreen`
        // decisive; set overrides it from the next boot on.
        fullscreen: Schema.boolean(),
        // Same no-default rule as fullscreen: the launchpad boot gate reads
        // `value.launchpad ?? config.launchpad ?? true`, so cordis.yml stays
        // decisive while the user layer is unset.
        launchpad: Schema.boolean(),
        // Unset inherits cordis.yml; a saved choice takes effect after restart.
        terminalImages: Schema.boolean(),
        // Built-in action-shortcut overrides, one optional combo string per
        // action (see the keymap utility). Unset keeps the default binding
        // and the section's format() shows the effective combos.
        shortcuts: Schema.object(
          Object.fromEntries(SHORTCUT_ACTIONS.map(action => [action.id, Schema.string().required(false)])),
        ).required(false),
        // Session recap model preference; no defaults so unset stays
        // distinguishable from explicit overrides. Read live from the
        // settings service by recapRecent.
        recap: Schema.object({
          model: Schema.string(),
          reasoningEffort: Schema.string(),
        }),
      }),
      () => {
        const current = configValues<Config>(runtimeConfig)
        return { ...current, lang: isLang(current.lang) ? current.lang : undefined }
      },
    )
    type SettingsValue = {
      diffLayout?: 'auto' | 'split' | 'unified'
      lang?: 'zh' | 'en'
      whale?: boolean
      whaleIdle?: boolean
      whaleGirl?: boolean
      /** Raw user-layer value: junk is normalized at the apply site (the
       *  settings schema is a plain string, see applySplashFont). */
      splashFont?: string
      /** Raw user-layer value: junk is normalized at the apply site (the
       *  settings schema is a plain string, see applyBrand). */
      brand?: string
      minimal?: boolean
      fullscreen?: boolean
      launchpad?: boolean
      terminalImages?: boolean
      thinkingFold?: 'preview' | 'full'
      jobGroupFold?: 'auto' | 'always' | 'never'
      effortDefault?: string
      toolBackground?: ToolBackground
      scrollGutter?: ScrollGutterMode
      pageMargin?: PageMarginSetting
      foldTerminalCommand?: boolean
      turnUsageRow?: boolean
      promptSessionLabel?: boolean
      expandEditor?: boolean
      smoothStreaming?: boolean
      taskNotifications?: TaskNotifications
      notificationMethod?: NotificationMethod
      jumpBack?: boolean
      mermaidDiagrams?: boolean
      nerdFontIcons?: boolean
      codeFrameStyle?: CodeFrameStyle
      mathRendering?: MathRendering
      mathImageScale?: MathImageScale
      mathImageBacking?: MathImageBacking
      imageBacking?: ImageBacking
      imageTextFallback?: boolean
      latexMath?: boolean
      statusBar?: Partial<StatusBarConfig>
      /** Side-panel preferences; every member is optional, and an unset one
       *  falls through to cordis.yml and then to the store's own default. */
      sidePanel?: {
        splitEnabled?: boolean
        open?: boolean
        ratio?: number
        panels?: string
      }
      companion?: {
        skin?: string
      }
      /** btw thread context (settings `btw.*`): turns carried into the
       * next ask and the total character budget; both optional, falling
       * through to cordis.yml and then the store defaults (4 / 24000). */
      btw?: {
        contextTurns?: number
        contextBudget?: number
      }
      /** Session recap model preference (settings `recap.*`): optional route
       *  and effort read live by recapRecent; unset follows the shared
       *  auxiliary model (DSH 0.4+) or the primary model. */
      recap?: {
        model?: string
        reasoningEffort?: string
      }
      shortcuts?: Partial<Record<ShortcutActionId, string>>
    }
    const applyLayout = (value: SettingsValue): void => {
      if (!shadow) channel.setDiffLayout(value.diffLayout ?? config.diffLayout ?? 'auto')
    }
    const applyWhale = (value: { whale?: boolean }): void => {
      if (shadow) return
      channel.setWhale(value.whale ?? true)
    }
    /** Apply the idle-whale-behavior setting: live-toggle the channel flag. */
    const applyWhaleIdle = (value: { whaleIdle?: boolean }): void => {
      channel.setWhaleIdle(value.whaleIdle ?? true)
    }
    /** Apply the maid-portrait setting: live-swap the header art. */
    const applyWhaleGirl = (value: { whaleGirl?: boolean }): void => {
      channel.setWhaleGirl(value.whaleGirl ?? false)
    }
    /** 开屏大字字体（`dsh-tui.splashFont`）：`daily` 按本地日期轮换，其余 pin
     *  住一款；设置用户层优先于 cordis.yml，非法值回落 `daily`。 */
    const applySplashFont = (value: Pick<SettingsValue, 'splashFont'>): void => {
      if (shadow) return
      channel.setSplashFont(normalizeSplashFont(value.splashFont ?? config.splashFont))
    }
    /** 品牌外观（`dsh-tui.brand`）：`auto` 跟随后端（Claude 后端整套换橙、
     *  Codex 后端整套换薰衣草紫），其余固定一档；设置用户层优先于
     *  cordis.yml，非法值回落 `auto`。 */
    const applyBrand = (value: Pick<SettingsValue, 'brand'>): void => {
      if (shadow) return
      channel.setBrand(normalizeBrandSetting(value.brand ?? config.brand))
    }
    const applyMinimalUi = (value: { minimal?: boolean }): void => {
      if (shadow) return
      // `value.minimal` is the persisted settings key (never renamed); the
      // channel member is the minimal-UI flag, NOT the kernel preset.
      channel.setMinimalUi(value.minimal ?? false)
    }
    // Renderer settings are resolved before mount; later edits wait for restart.
    const applyRendererSettings = (value: SettingsValue): void => {
      if (rendererSettingsFrozen) return
      if (typeof value.fullscreen === 'boolean') {
        bootedFullscreen = value.fullscreen
      }
      if (typeof value.launchpad === 'boolean') {
        bootedLaunchpad = value.launchpad
      }
      bootedTerminalImages = lastBootedTerminalImages ?? value.terminalImages ?? config.terminalImages ?? true
    }
    // The /settings language field writes `lang` through the settings
    // service (user layer): apply it live and mirror it to lang.json so
    // the /lang command and next-boot resolution agree. DSH_TUI_LANG
    // stays the top precedence — a pinned env is never overridden by the
    // document.
    const applyLang = (value: SettingsValue): void => {
      if (!isLang(process.env.DSH_TUI_LANG) && isLang(value.lang)) {
        setLang(value.lang)
        writeLangPref(value.lang)
      }
    }
    // Display preferences ride the same namespace: /settings writes them
    // live and future render consumers observe the channel version bump.
    const applyDisplay = (value: SettingsValue): void => {
      if (shadow) return
      channel.setThinkingFold(value.thinkingFold ?? config.thinkingFold ?? 'preview')
      channel.setJobGroupFold(normalizeJobGroupFold(value.jobGroupFold ?? config.jobGroupFold))
      channel.setToolBackground(normalizeToolBackground(value.toolBackground ?? config.toolBackground))
      channel.setScrollGutter(normalizeScrollGutter(value.scrollGutter ?? config.scrollGutter))
      // Page margin: the channel carries the mode (tests observe it), the
      // module store drives the actual inset box above Chat — keep both in
      // lockstep so a live /settings edit re-lays out immediately.
      const pageMargin = normalizePageMargin(value.pageMargin ?? config.pageMargin)
      channel.setPageMargin(pageMargin)
      applyPageMargin(pageMargin)
      channel.setFoldTerminalCommand(value.foldTerminalCommand ?? config.foldTerminalCommand ?? false)
      channel.setTurnUsageRow(value.turnUsageRow ?? config.turnUsageRow ?? false)
      channel.setPromptSessionLabel(value.promptSessionLabel ?? config.promptSessionLabel ?? false)
      channel.setExpandEditor(value.expandEditor ?? config.expandEditor ?? true)
      channel.setSmoothStreaming(value.smoothStreaming ?? config.smoothStreaming ?? true)
      configureTaskNotifications(value.taskNotifications ?? config.taskNotifications, value.notificationMethod ?? config.notificationMethod)
      void applyJumpBackSetting(jumpBack, value.jumpBack ?? config.jumpBack ?? false, rawChannel.sessionRef.sessionId)
        .then(() => {
          if (process.platform === 'win32' && getJumpBackState().enabled) warmJumpBackHelper()
        })
      applyMermaidDiagrams(value.mermaidDiagrams ?? config.mermaidDiagrams)
      applyNerdFontIcons(value.nerdFontIcons ?? config.nerdFontIcons)
      applyCodeFrameStyle(value.codeFrameStyle ?? config.codeFrameStyle)
      applyMathRendering(resolveMathRendering(value, config))
      applyMathImageScale(value.mathImageScale ?? config.mathImageScale ?? 'auto')
      applyMathImageBacking(value.mathImageBacking ?? config.mathImageBacking ?? 'transparent')
      applyImageBacking(value.imageBacking ?? config.imageBacking ?? 'transparent')
      applyImageTextFallback(value.imageTextFallback ?? config.imageTextFallback)
      channel.setStatusBar(normalizeStatusBar(value.statusBar ?? config.statusBar))
      // Side panel: no channel member — the layout owns module-level stores
      // (they sit above the channel's version bump), so /settings writes them
      // directly and useSidePanel's own subscriptions re-lay out at once. An
      // unset user layer falls back to cordis.yml, then to the store default.
      applySidePanelSplitEnabled(value.sidePanel?.splitEnabled ?? config.sidePanel?.splitEnabled)
      applySidePanelOpen(value.sidePanel?.open ?? config.sidePanel?.open)
      applySidePanelRatio(value.sidePanel?.ratio ?? config.sidePanel?.ratio)
      // The stored value only: registration never rewrites it, so every apply
      // (boot or live, same CSV or a new one) is idempotent (issue #1662).
      applySidePanelPanels(value.sidePanel?.panels ?? config.sidePanel?.panels)
      applyCompanionSkin(value.companion?.skin ?? config.companion?.skin)
      applyBtwContextTurns(value.btw?.contextTurns ?? config.btw?.contextTurns)
      applyBtwContextBudget(value.btw?.contextBudget ?? config.btw?.contextBudget)
    }
    // Legacy user scopes layer over cordis.yml. Modern Config is already
    // resolved: an unset action must not revive its startup override.
    // Applied live so the very next keypress matches the new combos.
    const applyShortcuts = (value: SettingsValue): void => {
      const userLayer = value.shortcuts ?? {}
      const configLayer = scope.legacy ? config.shortcuts ?? {} : {}
      const merged: Partial<Record<ShortcutActionId, string>> = {}
      for (const action of SHORTCUT_ACTIONS) {
        const user = userLayer[action.id]
        const pinned = configLayer[action.id]
        const chosen = typeof user === 'string' && user.trim() !== ''
          ? user
          : (typeof pinned === 'string' && pinned.trim() !== '' ? pinned : undefined)
        if (chosen !== undefined) merged[action.id] = chosen
      }
      setKeymapOverrides(merged)
    }
    // The /settings default-reasoning-effort field (effortDefault): re-seat
    // the channel's future-sessions default without touching effort.json
    // (the user layer outranks that file). Only the field's own changes
    // re-apply — unrelated settings edits must not disturb a live /effort
    // choice mid-session.
    let lastEffortDefault: string | null | undefined = undefined
    /** True only while boot's first settings snapshot is applied: a capability
     *  backend restores its own effort at boot, and that first apply must not
     *  overwrite it (#1688). */
    let bootApplication = false
    const applyEffortDefault = (value: SettingsValue): void => {
      const next = value.effortDefault ?? null
      if (next === lastEffortDefault) return
      const level = next === null || next === 'auto' ? undefined : next
      // Capability backends restore their own effort. Boot is not a live edit:
      // Auto and resumed sessions keep that selection until the user changes it.
      const preserve = bootApplication && backendStart !== undefined && (level === undefined || backendStart.resumedSessionId !== undefined)
      if (!preserve && backendStart !== undefined && !channel.ready) { lastEffortDefault = undefined; return }
      if (!preserve && (channel.setDefaultEffort(level) as unknown) === false) { lastEffortDefault = undefined; return }
      lastEffortDefault = next
    }
    const apply = (next: SettingsValue): void => {
      applyLayout(next)
      applyWhale(next)
      applyWhaleIdle(next)
      applyWhaleGirl(next)
      applySplashFont(next)
      applyBrand(next)
      applyMinimalUi(next)
      applyLang(next)
      applyDisplay(next)
      applyEffortDefault(next)
      applyShortcuts(next)
      applyRendererSettings(next)
    }
    // One-time fullscreen factory-default migration (companion to the
    // schema + cordis.patch.yml flip false→true): a `fullscreen: false`
    // pinned in the settings user layer BEFORE the flip keeps overriding
    // the new default on every boot. The first boot past this code clears
    // that stale explicit choice; the migrations.json marker makes it
    // strictly once, so a `false` re-pinned afterwards always stands. The
    // boot decision cannot wait for the async doc write — the stale value
    // is shadowed out of the first apply below (destructuring omission,
    // not an explicit undefined), and the later watch commit (fullscreen
    // back to undefined) leaves the fullscreen decision unchanged.
    const bootSettings = scope.get()
    // The old migration applies only to the separate user layer. A modern
    // profile's explicit inline Config must never be mistaken for that layer.
    const fullscreenMigration = scope.legacy
      ? planFullscreenFactoryMigration(bootSettings.fullscreen, readAppliedMigrations())
      : 'done'
    void commitFullscreenFactoryMigration(fullscreenMigration, {
      unset: () => settingsCtx.settings.mutate(tuiSettingsNs, [{ op: 'unset', path: ['fullscreen'] }]),
    })
    if (fullscreenMigration === 'unset') {
      notifyChannel(t('settings-fullscreen-migrated'), { color: 'warning' })
    }
    const { fullscreen: staleFullscreen, ...migratedSettings } = bootSettings
    bootApplication = true
    apply(fullscreenMigration === 'unset' ? migratedSettings : bootSettings)
    bootApplication = false
    if (backendStart !== undefined) settingsCtx.effect(() => {
      let active = true
      let generation = channel.ready ? channel.agentBindingGeneration : undefined
      const stop = channel.subscribe(() => {
        if (!channel.ready || (lastEffortDefault !== undefined && generation === channel.agentBindingGeneration)) return
        // Adoption publishes several synchronous updates before its binding generation.
        queueMicrotask(() => {
          if (!active || !channel.ready) return
          if (generation !== undefined && generation !== channel.agentBindingGeneration) {
            lastEffortDefault = scope.get().effortDefault ?? null
          }
          generation = channel.agentBindingGeneration
          if (lastEffortDefault === undefined) applyEffortDefault(scope.get())
        })
      })
      return () => { active = false; stop() }
    })
    let lastTerminalImages = bootSettings.terminalImages ?? config.terminalImages ?? true
    let lastLaunchpad = bootSettings.launchpad ?? config.launchpad ?? true
    settingsCtx.effect(() => scope.watch(next => {
      apply(next)
      if (typeof next.fullscreen === 'boolean' && next.fullscreen !== bootedFullscreen) {
        notifyChannel(t('settings-fullscreen-restart'), { color: 'warning' })
      }
      const terminalImages = next.terminalImages ?? config.terminalImages ?? true
      if (terminalImages !== lastTerminalImages && terminalImages !== bootedTerminalImages) {
        channel.notify(t('settings-terminal-images-restart'), { color: 'warning' })
      }
      lastTerminalImages = terminalImages
      const launchpad = next.launchpad ?? config.launchpad ?? true
      if (launchpad !== lastLaunchpad && launchpad !== bootedLaunchpad) {
        notifyChannel(t('settings-launchpad-restart'), { color: 'warning' })
      }
      lastLaunchpad = launchpad
    }))
  })({ settings: tuiSettings, effect: ctx.effect.bind(ctx) })
  // The /settings screen's own section: the dsh-tui namespace comes from
  // the settings registration above, and the declared selects write `lang`
  // and `diffLayout` back through the settings service's revision-fenced
  // mutate (the watch applies both live).
  //
  // Shortcut fields: one text field per customizable action. The draft is
  // one or more ctrl+/alt+ combos (comma-separated); blank restores the
  // default, and a combo another action or a fixed editor binding already
  // owns is refused as invalid so remaps can never silently shadow.
  const shortcutFieldMeta = SHORTCUT_FIELD_META
  const shortcutFields: TuiSettingsField[] = SHORTCUT_ACTIONS.map(action => {
    const meta = shortcutFieldMeta[action.id]
    const defaults = action.defaults.join(', ')
    return {
      path: ['shortcuts', action.id],
      label: meta.label,
      descriptions: { zh: meta.zh },
      hint: meta.hintEn(defaults),
      hintDescriptions: { zh: meta.hintZh(defaults) },
      group: 'shortcuts',
      kind: 'text',
      format(value: unknown): string {
        return typeof value === 'string' && value.trim() !== '' ? value : effectiveComboString(action.id)
      },
      parse(text: string) {
        const draft = parseComboDraft(text)
        if (draft === undefined) return undefined
        if (draft.combos.length === 0) return { kind: 'clear' }
        if (draftComboConflicts(action.id, draft.combos)) return undefined
        return { kind: 'set', value: draft.combos.join(', ') }
      },
    }
  })
  // Prefer the composition's sections service; fall back to the in-package
  // local host. Real compositions have been observed disposing the whole
  // dsh-tui-* host-seam insert list right after load (issue #557), which
  // left this registration silently skipped and /settings read-only.
  // channel.ts reads through the same fallback, so both sides meet in the
  // same registry either way — but which registry that is can still change
  // after this registration: the service row may activate later, or reload
  // into an empty state. trackHostSettingsSection follows it, so the section
  // never strands in the registry /settings stopped reading.
  {
    const tuiSection: TuiSettingsSection = {
      ns: tuiSettingsNs,
      title: 'dsh-tui',
      groups: [...SETTING_GROUPS],
      fields: [
        {
          ...settingField('lang'),
          format(value: unknown): string {
            // Unset in settings.yaml: show the effective UI language
            // (env / cordis.yml / lang.json resolution) instead of a
            // blank "unset" that hides the current choice.
            return value === undefined || value === null ? getLang() : String(value)
          },
        },
        {
          ...settingField('fullscreen'),
          format(value: unknown): string {
            // Unset in settings.yaml: show what THIS session booted with
            // (the cordis.yml resolution) instead of a misleading false.
            return value === undefined || value === null ? String(bootedFullscreen) : String(value)
          },
        },
        {
          ...settingField('terminalImages'),
          label: terminalImagesDisabledByEnv ? 'Image previews (forced off)' : 'Terminal image previews',
          descriptions: { zh: terminalImagesDisabledByEnv ? '图片预览（环境强制关闭）' : '终端图片预览' },
          hint: terminalImagesDisabledByEnv
            ? 'Checkbox saves your preference. Relaunch without DSH_TUI_DISABLE_TERMINAL_IMAGES to enable previews.'
            : 'Preview images in supported terminals. Use /restart to apply. Sending images is unaffected.',
          hintDescriptions: {
            zh: terminalImagesDisabledByEnv
              ? '勾选框保存预览偏好；移除 DSH_TUI_DISABLE_TERMINAL_IMAGES 后重新启动才能显示图片。'
              : '在支持的终端中预览图片。修改后用 /restart 生效；不影响向模型发送图片。',
          },
          format(value: unknown): string {
            // The editor toggles this value; runtime overrides must not replace the preference.
            return String(value ?? config.terminalImages ?? true)
          },
        },
        {
          ...settingField('diffLayout'),
        },
        {
          ...settingField('thinkingFold'),
        },
        {
          ...settingField('jobGroupFold'),
        },
        {
          ...settingField('toolBackground'),
        },
        {
          ...settingField('scrollGutter'),
        },
        {
          ...settingField('pageMargin'),
          placeholder: 'normal',
          format(value: unknown): string {
            return String(value ?? config.pageMargin ?? DEFAULT_PAGE_MARGIN)
          },
          parse(text: string) {
            const draft = text.trim().toLowerCase()
            if (draft === '') return { kind: 'clear' }
            if (isPageMarginMode(draft)) return { kind: 'set', value: draft }
            const spec = parsePageMarginSpec(draft)
            return spec === undefined ? undefined : { kind: 'set', value: spec }
          },
        },
        {
          ...settingField('foldTerminalCommand'),
          format(value: unknown): string {
            // Unset in settings.yaml: show the effective resolution (cordis.yml
            // → off) instead of a blank — same rule as `fullscreen`'s field.
            return String(typeof value === 'boolean' ? value : config.foldTerminalCommand === true)
          },
        },
        {
          ...settingField('turnUsageRow'),
          format(value: unknown): string {
            // Same effective-resolution rule as foldTerminalCommand's field.
            return String(typeof value === 'boolean' ? value : config.turnUsageRow === true)
          },
        },
        {
          ...settingField('promptSessionLabel'),
        },
        {
          ...settingField('expandEditor'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is on.
            return String(typeof value === 'boolean' ? value : config.expandEditor !== false)
          },
        },
        {
          ...settingField('smoothStreaming'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is on.
            return String(typeof value === 'boolean' ? value : config.smoothStreaming !== false)
          },
        },
        {
          ...settingField('mermaidDiagrams'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is on.
            return String(typeof value === 'boolean' ? value : config.mermaidDiagrams !== false)
          },
        },
        {
          ...settingField('nerdFontIcons'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is off.
            return String(typeof value === 'boolean' ? value : config.nerdFontIcons === true)
          },
        },
        {
          ...settingField('taskNotifications'),
          format: value => String(value ?? config.taskNotifications ?? 'unfocused'),
        },
        {
          ...settingField('notificationMethod'),
          format: value => String(value ?? config.notificationMethod ?? 'auto'),
        },
        {
          ...settingField('jumpBack'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is off (D1a).
            return String(typeof value === 'boolean' ? value : config.jumpBack === true)
          },
        },
        {
          ...settingField('codeFrameStyle'),
        },
        {
          ...settingField('mathRendering'),
        },
        {
          ...settingField('mathImageScale'),
        },
        {
          ...settingField('mathImageBacking'),
        },
        {
          ...settingField('imageBacking'),
        },
        {
          ...settingField('imageTextFallback'),
          ...(imageTextFallbackDisabledByEnv ? {
            label: 'Character-cell image thumbnails (forced off)',
            descriptions: { zh: '无图形协议缩略图（环境强制关闭）' },
            hint: 'Checkbox saves your preference. Relaunch without DSH_TUI_IMAGE_TEXT_FALLBACK=0 to enable half-block thumbnails.',
            hintDescriptions: { zh: '勾选框保存偏好；移除 DSH_TUI_IMAGE_TEXT_FALLBACK=0 后重新启动才会生效。' },
          } : {}),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is on.
            return String(typeof value === 'boolean' ? value : config.imageTextFallback !== false)
          },
        },
        {
          ...settingField('recapOnOpen'),
          format(value: unknown): string {
            // Unset in settings.yaml: the default is on.
            return value === undefined || value === null ? 'true' : String(value)
          },
        },
        {
          ...settingField('effortDefault'),
          optionsSource: 'effort',
          format(value: unknown): string {
            // Unset in settings.yaml: show what a boot would actually start
            // on (the persisted /effort choice → the cordis effort default)
            // instead of a misleading blank.
            if (value === undefined || value === null) {
              return readEffortPref() ?? config.effort ?? 'auto'
            }
            return String(value)
          },
        },
        ...shortcutFields,
        {
          ...settingField('statusBar.compact'),
        },
        {
          ...settingField('statusBar.model'),
        },
        {
          ...settingField('statusBar.thinking'),
        },
        {
          ...settingField('statusBar.cwd'),
        },
        {
          ...settingField('statusBar.contextUsage'),
        },
        {
          ...settingField('statusBar.cache'),
        },
        {
          ...settingField('statusBar.cacheScope'),
        },
        {
          ...settingField('statusBar.tokens'),
        },
        {
          ...settingField('statusBar.cost'),
        },
        {
          ...settingField('statusBar.tps'),
        },
        {
          ...settingField('statusBar.gitBranch'),
        },
        {
          ...settingField('statusBar.sessionTitle'),
        },
        {
          ...settingField('statusBar.sessionId'),
        },
        {
          ...settingField('statusBar.goal'),
        },
        {
          ...settingField('statusBar.mode'),
        },
        {
          ...settingField('statusBar.contextBar'),
        },
        {
          ...settingField('statusBar.activity'),
        },
        {
          ...settingField('statusBar.trajectory'),
        },
        {
          ...settingField('statusBar.shortcutHint'),
        },
        {
          ...settingField('statusBar.pluginFields'),
        },
        {
          ...settingField('statusBar.pluginFieldsOrder'),
          // An empty draft means "show none" here, not the editor's default
          // "clear" (which would fall back to `*` and silently re-show every
          // field). `*` stays reachable by typing it, and an illegal shape
          // (`a`, `a;b`, a duplicate key) blocks the save instead of being
          // normalized into something the user did not ask for.
          parse(text: string): TuiSettingsFieldWrite | undefined {
            return parsePluginFieldsOrder(text).mode === 'invalid'
              ? undefined
              : { kind: 'set', value: normalizePluginFieldsOrder(text) }
          },
          // Unset in the user layer: show the value the footer actually uses
          // (the schema default, `*`) instead of a blank row that would read
          // as "none" next to the all-unchecked boxes.
          format(value: unknown): string {
            return normalizePluginFieldsOrder(value)
          },
        },
        {
          ...settingField('sidePanel.splitEnabled'),
          format(value: unknown): string {
            // Unset in the user layer: the effective default is on.
            return String(typeof value === 'boolean' ? value : config.sidePanel?.splitEnabled !== false)
          },
        },
        {
          ...settingField('sidePanel.open'),
          format(value: unknown): string {
            // Unset in the user layer: the effective default is off.
            return String(typeof value === 'boolean' ? value : config.sidePanel?.open === true)
          },
        },
        {
          ...settingField('sidePanel.ratio'),
          placeholder: '0.68',
          format(value: unknown): string {
            // Unset in the user layer: show the effective fraction.
            const ratio = typeof value === 'number' && Number.isFinite(value) ? value : config.sidePanel?.ratio
            return String(ratio ?? 0.68)
          },
          parse(text: string) {
            const draft = text.trim()
            if (draft === '') return { kind: 'clear' }
            const ratio = Number(draft)
            // Range gate mirrors the geometry contract (0.1–0.95): an
            // out-of-range draft would be silently clamped by the store, so
            // refuse it and let the editor keep the error badge instead.
            if (!Number.isFinite(ratio) || ratio < 0.1 || ratio > 0.95) return undefined
            return { kind: 'set', value: ratio }
          },
        },
        {
          ...settingField('sidePanel.panels'),
          placeholder: ALL_SIDE_PANELS,
          format(value: unknown): string {
            // Project what the store actually uses: a hand-edited value with
            // an unusable token must not read differently here than it does
            // in the PanelBar, so it is normalized exactly like the store
            // normalizes it. Unset in the user layer: the effective config
            // value (`*` by default), which the picker reads as "everything
            // checked".
            return normalizeSidePanelPanels(
              typeof value === 'string' && value.trim() !== '' ? value : config.sidePanel?.panels,
            )
          },
          parse(text: string) {
            const parsed = parseSidePanelPanels(text)
            if (parsed.mode === 'empty') return { kind: 'clear' }
            if (parsed.mode === 'all') return { kind: 'set', value: ALL_SIDE_PANELS }
            // Strict gate: a malformed token (or a list embedding `*`, or a
            // temporary address no later run could honour) is refused instead
            // of saved as something else.
            if (parsed.mode === 'invalid') return undefined
            return { kind: 'set', value: parsed.ids.join(',') }
          },
        },
        {
          // Like sidePanel.ratio: an out-of-range draft is rejected before
          // saving, and the store clamps to the same range anyway.
          ...settingField('btw.contextTurns'),
          placeholder: '4',
          format(value: unknown): string {
            const turns = typeof value === 'number' && Number.isFinite(value) ? value : config.btw?.contextTurns
            return String(turns ?? 4)
          },
          parse(text: string) {
            const draft = text.trim()
            if (draft === '') return { kind: 'clear' }
            const turns = Number(draft)
            if (!Number.isInteger(turns) || turns < BTW_CONTEXT_TURNS_MIN || turns > BTW_CONTEXT_TURNS_MAX) return undefined
            return { kind: 'set', value: turns }
          },
        },
        {
          ...settingField('btw.contextBudget'),
          placeholder: '24000',
          format(value: unknown): string {
            const budget = typeof value === 'number' && Number.isFinite(value) ? value : config.btw?.contextBudget
            return String(budget ?? 24000)
          },
          parse(text: string) {
            const draft = text.trim()
            if (draft === '') return { kind: 'clear' }
            const budget = Number(draft)
            if (!Number.isInteger(budget) || budget < BTW_CONTEXT_BUDGET_MIN || budget > BTW_CONTEXT_BUDGET_MAX) return undefined
            return { kind: 'set', value: budget }
          },
        },
        {
          ...settingField('launchpad'),
          format(value: unknown): string {
            // Unset in settings.yaml: the effective default is on — same
            // rule as expandEditor's field.
            return String(typeof value === 'boolean' ? value : config.launchpad !== false)
          },
        },
        {
          ...settingField('companion.skin'),
        },
        {
          ...settingField('whale'),
        },
        {
          ...settingField('whaleIdle'),
        },
        {
          ...settingField('whaleGirl'),
        },
        {
          ...settingField('splashFont'),
          format(value: unknown): string {
            // Unset in settings.yaml: show the effective resolution
            // (cordis.yml → daily) instead of a blank — same rule as the
            // `fullscreen` field.
            return normalizeSplashFont(value ?? config.splashFont)
          },
        },
        {
          ...settingField('brand'),
          format(value: unknown): string {
            return normalizeBrandSetting(value ?? config.brand)
          },
        },
        {
          ...settingField('minimal'),
        },
      ],
    }
    const disposeSection = trackHostSettingsSection(ctx, tuiSection)
    ctx.effect(() => () => { disposeSection() })
  }
  // DSH approval seam: the permission layer asks ApprovalService.request(),
  // which dispatches an `approval/request` waterfall. With no answerer the
  // chain falls through to the fail-closed 'unavailable', so register this
  // TUI as the interactive answerer for the agent it owns; requests for
  // other agents delegate down the chain (next()). Guarded on the service
  // being mounted — a bare composition without the dsh-base approval row
  // has nothing to answer into. channel.agentId tracks agent swaps
  // (/new, /resume, rewind), so ownership is re-evaluated per request.
  const approvalStore = new ApprovalStore(adapterRuntimeFor(ctx))
  bindApprovalStore(ctx, approvalStore)
  // A non-DSH backend answers its own permission prompts: the DSH answerer
  // is not registered for it.
  // The in-process DSH kernel installs it in `attachDsh`.
  const mountDshApprovals = (dshCtx: Context): void => {
    if (dshCtx.get('approval') !== undefined && backendStart === undefined) {
      dshCtx.on('approval/request', (req, next) => {
        // Park first: the ask must reach the panel even if announcing it fails.
        const parked = approvalStore.park(req).catch(() => next())
        // Only the attached session's ask belongs to this window: a background
        // session or a subagent carries its own agent id, so it still parks for
        // the panel and its needs-input badge but must not raise a toast here.
        const agentId = String(req.agent.id)
        const notice = dshApprovalNotice(
          { agentId, toolName: req.toolName, reason: reasonOf(req) },
          { attachedAgentId: channel.agentId, title: rawChannel.sessionTitle, backendId: rawChannel.sessionRef.backendId },
        )
        if (notice !== undefined) {
          try {
            announceApproval(notice, () => approvalStore.hasParkedRequest(req))
          } catch (error) {
            const detail = error instanceof Error ? error.message : String(error)
            logForDebugging(`approval notification failed (${detail})`)
          }
        }
        return parked
      })
      // Badge-flip push (P-4): React does not know the session log appended —
      // a source-badge verdict that only flips inside getSnapshot() surfaces
      // solely when something else re-renders. Feed the session firehose to
      // the store: it reacts only to tool/result (the sole verdict-flipping
      // event type), and its internal log-length memo skips appends from any
      // session other than the active ask's, so no agent filtering is needed
      // here. The firehose fires post-commit, after the event entered
      // session.events, so the recheck sees the settled result.
      dshCtx.on('session/event', (session, event) => approvalStore.noteSessionEvent(session.id, event))
      dshCtx.effect(() => () => approvalStore.settleAll('cancelled'))
    }
  }
  if (!dshInEntry && localReason === undefined) {
    mountDshApprovals(ctx)
    if (!shadow && backendStart === undefined && questionSeams?.registration.kind === 'waterfall') {
      observeQuestionWaits(ctx, uiMount, questionStore, approvalStore)
    }
  }
  // The agent view reads parked ask ids for its "needs input" state.
  rawChannel.bindApprovalStore(approvalStore)
  // A child waiting on a questionnaire is unsettled too, so its parent row
  // must not claim completion while the panel holds the answer.
  rawChannel.bindQuestionStore(questionStore)
  // The panel source Chat renders: the backend's own prompts off DSH.
  const panelApprovals = backendPermissions ?? approvalStore
  const herdr = attachHerdrIntegration({
    channel,
    questions: questionStore,
    approvals: panelApprovals,
  })
  if (herdr !== undefined) {
    ctx.effect(() => () => herdr.dispose())
  }
  // Positional command-line arguments are the initial prompt (issue #53):
  // `dsh-tui "run the tests"` forwards positionals through the dsh CLI,
  // which mounts them as ctx.cmdlineArgs. Reuse the snapshot read for resume
  // selection above, supporting both `{ get() }` and legacy `{ args }` hosts.
  // Submit once the channel exists; delivery goes through the normal pending/inbox
  // chain, so no special timing is needed. The parser separates startup flags
  // from literal prompt text.
  // The standalone entry has no `ctx.cmdlineArgs` (its argv is the app's); a
  // replacement keeps the arguments but the first process sent their prompt.
  // Recovery has no destination for this prompt. Never queue it for a later kernel.
  const initialPrompt = launchPromptSent || recoveryOnly ? '' : initialPromptFromCmdlineArgs(cmdlineArgs ?? process.argv.slice(2))
  // The queue a /restart carried over: held, never auto-sent (heldInputs.ts).
  const stopHeldInputs = adoptHeldInputs(channel)
  if (stopHeldInputs !== undefined) ctx.effect(() => stopHeldInputs, 'dsh-tui held inputs after startup')
  if (initialPrompt) {
    // A placeholder session refuses sends and nothing replays them after
    // adoption: hold the prompt until the channel is ready.
    if (channel.ready) {
      submitChannel(initialPrompt)
    } else {
      const unsubscribe = channel.subscribe(() => {
        if (!channel.ready) return
        unsubscribe()
        submitChannel(initialPrompt)
      })
      ctx.effect(() => unsubscribe, 'dsh-tui initial prompt after startup')
    }
  }
  // The /update that restarted into this process skipped the engine. Its own
  // screen was torn down in the same tick, so the guidance lands here, on the
  // mount that survives the boot recompose.
  if (!shadow) {
    ctx.effect(() => deliverEngineSkipReport(channel, skip => {
      channel.pushLocal(skip.title, skip.report.split('\n').map(line => line.trimEnd()), { lineLimit: 2000 })
      notifyChannel(skip.toast, { color: 'warning' })
    }), 'dsh-tui engine skip report after startup')
  }
  // Attach the stderr reporter to the live channel and flush anything a
  // startup-spawned server produced while the channel didn't exist yet.
  notifyStderr = (text, options) => notifyChannel(text, options)
  // The question-seat alert was raised before the channel existed; flush it
  // now so it lands as an in-UI notice, not only in the log file.
  if (questionSeatNotice !== undefined) {
    notifyChannel(questionSeatNotice, { color: 'error' })
    questionSeatNotice = undefined
  }
  for (const [text, options] of stderrBacklog.splice(0)) {
    notifyStderr(text, options)
  }
  // Single exit funnel: `/exit` and double Ctrl+C land here, and so does
  // the unmount triggered by a cordis context teardown — but the two must
  // not share a fate (issue #12). The DSH launcher's boot-time recompose
  // disposes every entry once; treating that teardown as a user exit killed
  // the process before the recomposed tree could re-mount the TUI (the
  // "flash back to bash with no error" symptom). Teardown only unmounts the
  // UI; user exit runs the full leave sequence: unmount() restores the
  // terminal (cursor, raw mode, mouse tracking) and the explicit newlines
  // keep the shell prompt from overlapping the TUI's last line.
  let instance: Awaited<ReturnType<typeof render>> | undefined
  let exited = false
  let updateRequested = false
  let updateChecking = false
  /** The preflight plan for /update (TUI + engine + launcher, #1844). */
  let updatePlan: UpdatePlan | undefined
  // `/restart` flag: same exit funnel as `/update` minus the pnpm step —
  // write the resume target, restore the terminal, respawn the process with
  // the original argv, and let the fresh boot attach the same session.
  let restartRequested = false
  // The launchpad kernel selector's switch target: set once a choice was
  // accepted; the exit funnel then respawns onto that kernel (a NEW session —
  // no resume markers at all).
  let backendSwitchRequested: KernelBackendId | undefined
  // A signal or `ctx.appExit` via the entry's exit seam: the clean-exit branch
  // runs as for `/quit`, then ends the process by the signal / with the code.
  let processExitRequest: ExitRequest | undefined
  // The profile this process was booted with (`dsh --profile <name>`); dsh
  // exposes it nowhere else, and /update must update the installation the
  // user is actually running, not a hard-coded one.
  const profile = resolveDshProfileName() ?? runtimeOptions.profile
  // Single exit funnel: `/exit` and double Ctrl+C land here, and so does
  // the unmount triggered by a cordis context teardown — but the two must
  // not share a fate (issue #12). Teardown only unmounts the UI; user exit
  // runs the full leave sequence below (resume marker, terminal restore,
  // update handoff or resume hint).
  /** The session id for a restart or update handoff, or empty when the backend
   * has not persisted it and the replacement must start fresh. */
  const handoffSessionId = (): string => {
    if (backendStart !== undefined) return backendStart.persisted(channel.agentId, channel.rows) ? channel.agentId : ''
    return isUnstoredFreshSession(liveDshAgent()?.session) ? '' : channel.agentId
  }
  const handoffHint = backendStart === undefined ? undefined : (sessionId: string): string => backendStart.resumeCommand(sessionId)
  const funnel = createExitFunnel({
    onUserExit: error => {
      // Mirror the funnel's internal exited flag for the /update and
      // background-check guards that still read the outer one.
      exited = true
      if (error !== undefined) {
        // runCrashExit keeps the diagnostics apart from the resume markers
        // and the terminal cleanup, so a throw while describing the error
        // cannot skip finishExit.
        runCrashExit({
          error,
          logError: message => { ctx.logger.error(message) },
          appendLog: appendCrashLog,
          logRestart: logRestartEvent,
          logDebug: logForDebugging,
          // A crash must leave the resume marker a clean exit would leave: the
          // launcher's next start (and its safe-mode retry) then reopens the
          // session the user was actually in instead of a blank one. Only the
          // resumable case writes — unlike the clean-exit branch below, a crash
          // never CLEARS a marker, so a session the user still has cannot be
          // dropped by a failure that happened before the first message landed.
          writeResumeMarkers: () => {
            writeCrashResumeMarkers({
              ctx,
              backendStart,
              channel,
              startupAgent: agent,
              writeResumeTarget,
              refreshLastRunRecord,
            })
          },
          finish: crashLine => {
            void finishExit(
              ctx,
              instance,
              bootedFullscreen,
              undefined,
              crashLine,
              () => disposeRootAndExit(ctx, 1),
            )
          },
        })
        return
      }
      if (updateRequested) {
        // The plan is assigned in the same onUpdate block that raises
        // `updateRequested`; capturing it keeps the narrowed type inside the
        // exit closure. Unreachable, but exiting non-zero beats hanging.
        const plan = updatePlan
        if (plan === undefined) {
          void disposeRootAndExit(ctx, 1)
          return
        }
        try {
          // Non-DSH sessions keep their marker in backend prefs, not DSH's `resume.txt`.
          if (backendStart === undefined) {
            const sessionId = handoffSessionId()
            if (sessionId === '') clearResumeTarget()
            else writeResumeTarget(sessionId)
          } else if (backendStart.persisted(channel.agentId, channel.rows)) backendStart.sessionPrefs.setLastSession(channel.agentId)
        } catch {
          // Resume persistence is best effort and must never block an update.
        }
        refreshLastRunRecord()
        const hintText = isStandaloneRuntime()
          ? t('update-standalone-starting')
          : t('update-starting')
        void finishExit(
          ctx,
          instance,
          bootedFullscreen,
          hintText,
          undefined,
          () => runUpdate(ctx, profile, handoffSessionId(), plan, backendChoice, handoffHint, exitSeam),
        )
        return
      }
      // The launcher consumed --no-dsh. Carry the mode, not a localized
      // diagnostic, through replacements that re-enter host-entry directly.
      const localEnv: Record<string, string> = {}
      if (localReason !== undefined) localEnv[LOCAL_REASON_ENV] = localReason.code
      else if (compositionFailed && (backendSwitchRequested ?? backendChoice) !== 'dsh') localEnv[LOCAL_REASON_ENV] = 'host'
      // The kernel selector's switch: the same respawn machinery, no resume.
      // The new kernel starts a NEW session — no resume target is written
      // (this kernel's sessions stay persisted; /resume finds them again
      // after switching back), and restartTui's backend option deletes the
      // inherited DSH_TUI_RESUME_SESSION marker from the replacement env.
      // kernel.json was already written when the choice was accepted.
      if (backendSwitchRequested !== undefined) {
        // Captured: the closure below runs after this block, where the outer
        // `let` is no longer narrowed.
        const switchingTo = backendSwitchRequested
        logRestartEvent('funnel: backend-switch branch entered', { backend: switchingTo })
        // Fullscreen keeps the alternate screen and writes the "switching"
        // notice into it until the replacement takes over (see handoffAck.ts);
        // inline restores the main screen and writes the notice there.
        logRestartEvent(handoffEventTag('starting'), { backend: switchingTo })
        const keepAlt = bootedFullscreen
        void finishExit(
          ctx,
          instance,
          bootedFullscreen,
          formatHandoffNotice('starting', { name: backendLabel(switchingTo), color: process.stdout.isTTY === true }),
          undefined,
          () => runRestart(ctx, profile, '', undefined, {
            backend: switchingTo,
            env: localEnv,
            // The replacement's parent prints the same name this process just
            // put on screen (update.ts has no registry to look it up in).
            backendName: backendLabel(switchingTo),
            ...(keepAlt ? { handoffScreen: 'alt' } : {}),
          }, exitSeam),
          { keepAltScreen: keepAlt },
        )
        return
      }
      // `/restart`: same handoff as the update path, no installation step.
      // A fresh initialization-only session has no log to reopen. Restart
      // it fresh; saved sessions keep their identity across the handoff.
      if (restartRequested) {
        beginRestartAttempt(channel.agentId)
        logRestartEvent('funnel: /restart branch entered')
        try {
          if (backendStart === undefined) {
            const sessionId = handoffSessionId()
            if (sessionId === '') clearResumeTarget()
            else writeResumeTarget(sessionId)
          } else if (backendStart.persisted(channel.agentId, channel.rows)) backendStart.sessionPrefs.setLastSession(channel.agentId)
          logRestartEvent('funnel: resume target updated')
        } catch (error) {
          // Resume persistence is best effort and must never block a restart.
          logRestartEvent('funnel: resume target write failed', {
            message: error instanceof Error ? error.message : String(error),
          })
        }
        refreshLastRunRecord()
        // The queue dies with this process (the kernel records it canceled);
        // the replacement parks the same inputs, images included, as held
        // dock rows (#1651). Their bytes are read now, while the session's
        // attachment store is still up; the spawn waits for them.
        const held = collectHeldInputs(channel.pending, stageId => channel.stagedImage(stageId))
        void finishExit(
          ctx,
          instance,
          bootedFullscreen,
          // This line is the one the user actually sees before the terminal is
          // handed over (the composer's toast dies with the unmount): a
          // mid-turn restart must say that the running turn is interrupted,
          // not promise a clean resume.
          t(channel.working ? 'restart-during-turn' : 'restart-starting'),
          undefined,
          () => {
            // A failed collection must still restart, without the carried
            // input: the alternative is a half-disposed process that never
            // spawns a replacement. The texts stay in the composer's own
            // history either way.
            // `then(onOk, onErr)`, not `.then(...).catch(...)`: the catch form
            // also swallows a synchronous throw from `runRestart`, which would
            // dispose the root a second time and race two replacements for the
            // same session mount.
            const restart = (heldEnv?: Record<string, string>): void => {
              runRestart(ctx, profile, handoffSessionId(), handoffHint, {
                kernel: backendChoice, env: { ...localEnv, ...heldEnv },
              }, exitSeam)
            }
            void held.then(inputs => restart(writeHeldInputs(inputs)), () => restart())
          },
        )
        return
      }

      // Judge against the live session behind the channel (channel.agentId),
      // not the boot-time agent captured above: /resume, /new and /model swap
      // the active agent, so the captured reference can go stale (see
      // isExitResumable).
      let hint: string | undefined
      if (backendStart !== undefined) {
        // Each non-DSH backend provides its marker and resume command; DSH uses
        // `resume.txt`.
        const resumable = backendStart.persisted(channel.agentId, channel.rows)
        try {
          if (resumable) backendStart.sessionPrefs.setLastSession(channel.agentId)
        } catch {
          // Resume persistence is best effort and must never block shutdown.
        }
        hint = resumable ? `Resume with the command below:\n${backendStart.resumeCommand(channel.agentId)}` : undefined
      } else if (!recoveryOnly) {
        const resumable = isExitResumable({
          pendingCount: channel.pending.length,
          liveAgent: liveDshAgent(),
          startupAgent: agent,
        })
        try {
          if (resumable) writeResumeTarget(channel.agentId)
          else clearResumeTarget()
        } catch {
          // Resume persistence is best effort and must never block shutdown.
        }
        hint = resumable
          ? `Resume with the command below:\n${resumeCommand(profile, channel.agentId)}`
          : undefined
      }
      // Same resumability as the markers above.
      refreshLastRunRecord()
      const request = processExitRequest
      void finishExit(
        ctx,
        instance,
        bootedFullscreen,
        hint,
        undefined,
        () => {
          if (request === undefined) disposeRootAndExit(ctx, 0)
          else if (request.kind === 'code') disposeRootAndExit(ctx, request.code)
          // A signal: the process dies by it once the root is down (bounded
          // as any dispose; the stalled case dies by it too).
          else disposeRootAndThen(ctx, () => { dieBySignal(request.signal) }, () => { dieBySignal(request.signal) })
        },
      )
    },
  })
  const handleExit = funnel.handleExit
  const exitSeam = runtimeOptions.exitSeam
  const requestProcessExit = (request: ExitRequest): ExitRequestAnswer => {
    // A handoff is under way: no backstop, which could kill the supervisor of
    // a replacement already up; superviseReplacement takes the seam over.
    if (updateRequested || restartRequested || backendSwitchRequested !== undefined) return 'supervising'
    // A `/quit` or a crash is already ending this process.
    if (exited) return 'pending'
    processExitRequest = request
    logRestartEvent('funnel: process exit requested', request.kind === 'signal' ? { signal: request.signal } : { code: request.code })
    if (handleExit()) return 'exiting'
    // The tree is being torn down: the funnel cannot own the process.
    processExitRequest = undefined
    return 'refused'
  }
  if (exitSeam !== undefined) exitSeam.request = requestProcessExit

  /** The launchpad kernel selector's accept path (the Chat side passes the
   *  chosen kernel through onSwitchBackend — the prop wiring lands together
   *  with the selector's Chat rendering). Persists the choice BEFORE the
   *  teardown, so a crash mid-handoff still leaves the pick remembered, then
   *  exits into the funnel's backend-switch branch: a fresh session on the
   *  new kernel; this kernel's sessions stay persisted (/resume finds them
   *  again after switching back). */
  const switchBackend = (backend: KernelBackendId): void => {
    if (exited || restartRequested || backendSwitchRequested !== undefined) return
    backendSwitchRequested = backend
    writeKernelPrefs({ backend })
    logRestartEvent('command: backend switch accepted', { backend })
    notifyChannel(t('kernel-switch-restarting', { name: backendLabel(backend) }))
    handleExit()
  }

  /** /channel changed the active channel's connection. The running CLI child
   *  cannot change its baseUrl or token, so restart through the same funnel
   *  branch as a kernel switch: same kernel, new session, no resume target.
   *  The caller supplies the notice. */
  const restartFreshSession = (notice: string): void => {
    if (exited || restartRequested || backendSwitchRequested !== undefined) return
    if (backendChoice === 'codex') restartRequested = true
    else backendSwitchRequested = backendChoice
    logRestartEvent('command: channel connection switch accepted', { backend: backendChoice })
    notifyChannel(notice)
    handleExit()
  }

  // Process-level crash backstop (see installNestedUpdateOverflowProcessGuard):
  // an uncaught exception or unhandled rejection that is NOT the React #185
  // overflow would otherwise take Node's default path and kill the process
  // before this funnel runs — no resume marker, no terminal restore, and the
  // launcher's "entered safe mode" prompt on what looks like a lost session.
  // Route it through the same teardown a fatal RENDER error uses: unmount,
  // `dsh-tui crashed: …`, dispose, exit 1. Fail loud stays intact — the funnel
  // returns false when it has already settled or the tree is being torn down
  // (host recompose), and the guard then rethrows to Node's default crash.
  // DSH_TUI_NO_185_PROCESS_GUARD=1 skips the guard entirely, leaving process
  // error policy to the host exactly as before.
  registerProcessGuardFatalSink((error, origin) => {
    // An undefined reason (`Promise.reject()`, `throw undefined`) must not reach
    // the funnel as-is: `error !== undefined` is what selects the crash path, so
    // a bare undefined would exit 0 while this sink claims the process.
    const fatal = fatalReasonForExit(error, origin)
    // Reading .message or String() can throw on a hostile value, and this
    // runs before the funnel latch: an escape here would reach Node's default
    // crash handler with no terminal cleanup. runCrashExit serializes the
    // value safely later.
    try {
      ctx.logger.error(`dsh-tui: fatal ${origin}: ${fatal instanceof Error ? fatal.message : String(fatal)}`)
    } catch {
      try {
        ctx.logger.error(`dsh-tui: fatal ${origin}: (unserializable reason)`)
      } catch {
        // Logging is gone; the funnel still must run.
      }
    }
    return handleExit(fatal)
  })

  // External injection controller: Chat fills it with `{ append, submit }`
  // every render; the injection socket (opened below) drives it. A ref rather
  // than a prop callback so the socket handler always reaches the live Chat.
  const injectControllerRef = React.createRef<InjectController | null>() as React.RefObject<InjectController | null>

  // Chat's `fullscreen` prop must match the root wrap below, or the
  // full-screen surfaces inside Chat (session browser, settings, trajectory,
  // subagent pages) would nest a SECOND <AlternateScreen> — whose unmount
  // writes DEC 1049 exit and drops the whole app back to the main screen
  // (the stable /resume→Esc "exited fullscreen" repro). File-backed settings
  // already applied synchronously above, so bootedFullscreen matches.
  /**
   * One-shot workspace-home landing.
   *
   * Only an ORDINARY launch is eligible: an explicit resume (`--resume` /
   * `-c` / the launcher's remembered target), an explicit workspace target, and
   * a first prompt all mean the user already said where they want to be, and
   * covering that with a browser would be the TUI second-guessing them. The
   * `seen` marker is written when the screen is dismissed (see `closeHome`),
   * so a process that dies before the first frame does not consume it.
   */
  const homeSeen = readHomePrefs().seen === true
  /**
   * 「普通启动」在这里有两档口径，差在**工作区目标算不算**：
   *
   *   - 落地页与首启引导只认「没说要回到哪儿」：没有 resume 目标、没有首句。
   *   - home（会话与工作区）还多认一条「没说在哪儿干活」——那一屏问的就是这个。
   *
   * 工作区目标**不能**进前者的判定：`dst` 那类 launcher 默认把 cwd 当工作区
   * 目标喂进来（D:/node/dst.cmd 里 set DSH_TUI_WORKSPACE_TARGET=%CD%），一旦
   * 算进去，落地页在本机最主流的启动方式下**永远不出**——用户实测「既没看到
   * ob 也没看到 lp」的根因就是这一条。
   *
   * Two of the three boot screens are DSH screens: the workspace home lists
   * DSH sessions and workspaces, and the first-run guide configures a DeepSeek
   * key. The launchpad is not one of them: it is where the first sentence gets
   * typed, so a remembered claude kernel boots onto it too (the session the
   * plugin opened keeps warming underneath) — only a resume target skips it
   * and opens straight into its conversation.
   */
  const dshBoot = backendStart === undefined && !recoveryOnly
  const noResume = isLandingLaunch({ launchSessionId: bootSessionId, initialPrompt })
  const openHomeOnBoot = dshBoot && !homeSeen && noResume && requestedWorkspace === undefined
  /**
   * The launchpad is NOT one-shot the way the workspace home is: every
   * ordinary launch starts on it, because it is where the first sentence gets
   * typed rather than a tutorial that retires itself — on every backend: a
   * remembered claude kernel lands here exactly like a dsh one (the `dshBoot`
   * gate below is deliberately absent). The /settings `launchpad` toggle
   * (settings user layer over cordis.yml, resolved into `bootedLaunchpad`
   * above) is the persistent off switch — off boots straight into the chat
   * page. `DSH_TUI_NO_LAUNCHPAD=1` remains the env escape hatch (an
   * automation that wants the old blank conversation and no dialog in front
   * of it).
   */
  const launchpadOnBoot = !recoveryOnly && noResume && bootedLaunchpad && process.env.DSH_TUI_NO_LAUNCHPAD !== '1'
  /**
   * The first-run guide. Gated on its own preference (not on `homeSeen`): the
   * two answer different questions, and an install that already knows its
   * workspace may still never have configured a key.
   */
  const onboardingOnBoot = dshBoot && noResume && shouldOfferOnboarding()
  // 品牌镜像初值（branding.ts）：首帧渲染前铺好，避免 Claude 后端先画一屏
  // 蓝再变橙。Chat 里的 effect 会在品牌解析变化时跟进更新这个镜像。
  setActiveBrand(resolveBrand(config.brand, backendChoice))
  const liveThemeHost = (): TuiThemeHost | undefined => getHostThemes(ctx.get('tuiThemes') as TuiThemeRuntime | undefined)
  let dshUnavailableHint = localReason === undefined ? undefined : t('host-dsh-unavailable', { reason: localReason.message })
  const listKernelEntries = (): readonly KernelEntry[] => kernelEntriesOf(listOfferedBackends()).map(entry =>
    dshUnavailableHint !== undefined && entry.id === 'dsh'
      ? { ...entry, alwaysAvailable: false, unavailableHint: dshUnavailableHint }
      : entry)
  const customAcp = createCustomAcpManagerHost({ warn: message => ctx.logger.warn(message), listKernelEntries })
  const buildChat = (): React.ReactElement => React.createElement(Chat, {
    channel,
    renderScene: createChannelSceneOutlet(() => rawChannel.pluginScene),
    questionStore,
    approvalStore: panelApprovals,
    injectControllerRef,
    openHomeOnBoot,
    launchpadOnBoot,
    onboardingOnBoot,
    // The dsh-tui-extensions row's services (managed dialogs, status line,
    // shortcuts). Soft-consumed: absent the row (stale patch, bare embed),
    // Chat falls back to inert stores and no shortcut registry.
    extensionDialogs: getHostDialogStore(ctx.get('tuiDialogs') as TuiDialogRuntime | undefined),
    bonusNotices: (ctx.get('dshAuth') as DshAuthService | undefined)?.coupons,
    extensionStatus: getHostStatusStore(ctx.get('tuiStatus') as TuiStatusRuntime | undefined),
    // The working line's semantics belong to the dsh-working-activity plugin's
    // session projection; this store is the read side of that seam, so the TUI
    // no longer runs a second activity tracker of its own.
    activityStore,
    extensionShortcuts: getHostShortcuts(ctx.get('tuiShortcuts') as TuiShortcutRuntime | undefined),
    // Plugin `@` completion rows (same row); absent ⇒ files only.
    extensionMentions: getHostMentions(ctx.get('tuiMentions') as TuiMentionRuntime | undefined),
    themeHost: liveThemeHost(),
    // Full-screen surfaces inside Chat — the trajectory scene and the session
    // browser — enter the alt screen themselves in inline mode; in fullscreen
    // the tree is already wrapped below, so they must not nest.
    fullscreen: bootedFullscreen,
    onExit: () => handleExit(),
    // `/restart`: respawn this process and resume the session, no update.
    onRestart: () => {
      if (exited || restartRequested) return
      restartRequested = true
      logRestartEvent('command: /restart accepted')
      notifyChannel(t('restart-starting'))
      handleExit()
    },
    // Kernel selector (/kernel and the launchpad row): the choice goes to
    // kernel.json and the exit funnel restarts onto that kernel with a new
    // session. The old kernel's sessions stay listed for /resume.
    onSwitchBackend: switchBackend,
    // /channel: restart with a new session after the connection changed.
    onRestartFreshSession: restartFreshSession,
    // The backend registry as the picker sees it: the UI takes data, not the
    // registry (P0). dsh first, then the manifest order — picker order. Entries
    // that registered without an admission are not offered (B-2).
    dshHostAvailable: dshUnavailableHint === undefined,
    kernelEntries: listKernelEntries(),
    customAcp,
    onProbeKernels: () => probeKernels(ctx, sessionCwd),
    // The kernel picker's SDK install wizard (a dim row's Enter): the surface of
    // whichever row the user picked, looked up by id — the manifest says what to
    // install and with which executor, this host holds the actions.
    onResolveSdkInstall: installSurfaceFor,
    // `/plugin install <spec>` (C-4): lazy-load `./plugin-install.js` on first
    // actual install invocation so startup does not parse the 825-line write
    // flow or its feed/declaration helpers when the user never runs `/plugin install`.
    onPluginInstall: createLazyPluginInstallEntry(ctx, {
      ownVersion: installedTuiVersion(),
      profileName: profile ?? resolveDshProfileName(),
    }),
    // `/plugin remove|enable|disable` (C-5): lazy-load `./plugin-manage.js` on
    // first actual lifecycle invocation, keeping synchronous form/service checks.
    onPluginManage: createLazyPluginManageEntry(ctx, {
      profileName: profile ?? resolveDshProfileName(),
    }),
    // `/team [status|on|off]`: the live team report and, on hosts with a
    // per-session selection, its switch (team-mode.ts). A bundle host keeps
    // `/plugin enable|disable`, which shares the lifecycle flow.
    onTeamCommand: createTeamCommandEntry(ctx, {
      profileName: profile ?? resolveDshProfileName(),
      // The bound session's live Agent; team-mode walks to the tree root whose
      // saved selection owns the switch (a descendant is rejected upstream).
      rootAgent: () => liveDshAgent(),
    }),
    kernelPinned: backendPinned,
    // Only a `dsh --profile <name>` launch has a profile installation for
    // `/update` to act on; source checkouts and `--config` overlays get the
    // unavailable notice instead.
    onUpdate: profile === undefined ? undefined : () => {
      if (exited || updateRequested || updateChecking) return
      updateChecking = true
      // Resolve the WHOLE set before tearing the TUI down (#1844): the TUI
      // target, the engine version its peer range validates, and whether the
      // global launcher lags. An already-current TUI does NOT end the check —
      // the engine and launcher layers may still have work to do.
      void resolveUpdatePlan().then(async (plan) => {
        if (exited || updateRequested) return
        const state = updatePlanState(plan)
        if (state === 'blocked') {
          // The composer toast is a single truncated row; the refusal promises
          // a manual repair command, so the complete text goes into a durable
          // transcript report and the toast stays a short pointer.
          const blocked = blockedUpdateMessages(plan)
          channel.pushLocal(
            blocked.title,
            blocked.report.split('\n').map(line => line.trimEnd()),
            { lineLimit: 2000 },
          )
          notifyChannel(blocked.toast, { color: 'warning' })
          return
        }
        if (state === 'empty') {
          notifyChannel(t('update-plan-empty', { layers: updatePlanSuite(plan) }))
          return
        }
        if (state === 'idle') {
          const report = idleReportMessages(plan)
          if (report !== undefined) {
            // The composer toast is one truncated row; either the engine cannot
            // be aligned automatically (with a computed repair command) or a
            // newer release is waiting for a TUI that declares it, so the whole
            // explanation goes into the durable transcript.
            channel.pushLocal(
              report.title,
              report.report.split('\n').map(line => line.trimEnd()),
              { lineLimit: 2000 },
            )
            notifyChannel(report.toast, { color: 'warning' })
            return
          }
          notifyChannel(t('update-plan-idle', {
            current: plan.tui.kind === 'latest' ? plan.tui.current : installedTuiVersion() ?? 'unknown',
            reason: describeLauncherStepReason(plan.launcher) ?? describeHostStepReason(plan.host),
          }), { color: 'warning' })
          return
        }
        if (plan.tui.kind === 'unknown') {
          notifyChannel(t('update-check-failed'))
        } else if (plan.tui.kind === 'update') {
          // 0.7.0/0.7.1 hard-inject tuiWorkspaces at the code level; under
          // an older global launcher patch (no service row) that is a
          // permanent boot deadlock (issues #183/#307, the exact report
          // "pending (waiting for service: tuiWorkspaces)"). A stale mirror
          // pinning /update onto that range must be refused, not installed.
          if (isBootDeadlockTarget(plan.tui.latest)) {
            notifyChannel(t('update-refused-deadlock', {
              latest: plan.tui.latest,
              authoritative: plan.tui.authoritative ?? plan.tui.latest,
            }), { color: 'warning' })
            return
          }
          if (plan.tui.authoritative !== undefined) {
            notifyChannel(t('update-mirror-lag', { latest: plan.tui.latest, authoritative: plan.tui.authoritative }))
          }
        }
        if (!await confirmUpdateStorageMigration(plan, questionStore)) return
        if (exited || updateRequested) return
        if (channel.working) {
          notifyChannel(t(WORKING_GATE_NOTICES.update), { color: 'warning' })
          return
        }
        updatePlan = plan
        if (isStandaloneRuntime()) {
          notifyChannel(t('update-standalone-starting'))
        } else {
          const layers = updatePlanLayers(plan)
          notifyChannel(layers.length === 0 ? t('update-starting') : t('update-plan-starting', { layers: layers.join(' · ') }))
        }
        updateRequested = true
        handleExit()
      }).finally(() => { updateChecking = false })
    },
  })
  // Freeze the fullscreen decision only NOW, right before the tree mounts:
  // Chat above was created after the same settingsReady await, so the root
  // wrap and the `fullscreen` prop share one value; a mid-session /settings
  // edit from here on is persisted for the next boot (the watch notifies),
  // never applied live (swapping layouts requires re-mounting the tree).
  // Host recompose hardening: never regress a fullscreen session to inline
  // on a re-mount whose settings application arrived late (see the module
  // latch note). A fresh process still resolves from config + settings
  // normally — the latch is undefined there.
  if (bootedFullscreen === false && lastBootedFullscreen === true) {
    bootedFullscreen = true
  }
  rendererSettingsFrozen = true
  // fullscreen: wrap the tree in <AlternateScreen> (DEC 1049 + SGR mouse
  // tracking), which turns on in-app text selection (copy-on-select via
  // useCopyOnSelect), wheel scroll, and click/hover hit-testing. Inline
  // mode leaves the mouse to the terminal emulator's native selection.
  // PageMargin keeps the whole UI inset from the terminal edges (some
  // terminals — bare WSL/tmux/SSH — have no own padding, so text touches
  // the screen border). It must sit INSIDE AlternateScreen: the alt-screen
  // box sizes itself to the real terminal rows, while PageMargin reports
  // content-box dimensions to everything below it.
  const buildTree = (): React.ReactElement => {
    const chat = buildChat()
    const marginChildren = bootedFullscreen
      ? React.createElement(AlternateScreen, null, React.createElement(PageMargin, null, chat))
      : React.createElement(PageMargin, null, chat)
    return React.createElement(ThemeProvider, {
      themeHost: liveThemeHost(),
      children: marginChildren,
    })
  }
  const tree = buildTree()
  // Kernel-switch replacement: send the ready ACK once the first frame after
  // adoption is flushed. Does nothing on an ordinary boot.
  armFirstFrameAck(process.stdout)
  markBoot('render-start')
  // The entry's composition right after the mount freezes the event loop for
  // a while: it waits for the first frame to reach the terminal.
  const awaitsFirstFrame = entrySlot !== undefined
  let frameFlushed = (): void => undefined
  const firstFrame = awaitsFirstFrame ? new Promise<void>(resolve => { frameFlushed = resolve }) : undefined
  instance = await render(tree, {
    exitOnCtrlC: false,
    terminalImages: bootedTerminalImages,
    ...(awaitsFirstFrame ? { onFrame: () => { frameFlushed() } } : {}),
  })
  markBoot('render-done')
  const isRecompose = lastBootedFullscreen !== undefined
  lastBootedFullscreen = bootedFullscreen
  lastBootedTerminalImages = bootedTerminalImages
  logMouseDebug('apply mount', { bootedFullscreen, isRecompose })
  // /restart handoff diagnosis: the replacement got all the way to a mounted
  // UI, so any later death is post-boot (and its stderr keeps flowing to the
  // parent only within the survival window — this line is the durable mark).
  if (process.env.DSH_TUI_RESTART_CHILD === '1') {
    logRestartEvent('boot: UI mounted', { fullscreen: bootedFullscreen, isRecompose })
  }

  // External injection channel (dsh.nvim etc.): expose a per-session local
  // socket that appends text into the prompt input and submits it. Optional
  // integration — a bind failure degrades to "no channel" and never fails the
  // session. It follows the bound session: a placeholder still opening (empty
  // id) binds nothing, and adoption or a session switch rebinds under the new
  // id and cwd, closing the previous socket and discovery record (a connected
  // client reconnects through servers.json). Closed on teardown so neither leaks.
  let injectChannel: InjectChannel | null = null
  let injectSessionId = ''
  const bindInjectChannel = (): void => {
    if (channel.agentId === injectSessionId) return
    injectChannel?.close()
    injectChannel = null
    injectSessionId = channel.agentId
    if (injectSessionId === '') return
    injectChannel = openInjectChannel(
      injectSessionId,
      channel.cwd,
      {
        append: (text) => injectControllerRef.current?.append(text),
        submit: () => injectControllerRef.current?.submit(),
      },
      (message) => ctx.logger.warn(`dsh-tui: ${message}`),
    )
  }
  bindInjectChannel()
  const unsubscribeInject = channel.subscribe(bindInjectChannel)
  ctx.effect(() => () => {
    unsubscribeInject()
    injectChannel?.close()
    injectChannel = null
  }, 'dsh-tui inject channel')

  // Cross-process session mounting: publish the sessions this process has
  // mounted so another TUI (a different terminal process on the same machine)
  // can see them as occupied and refuse to mount the same log. Two processes
  // driving one session would interleave writes into a single append-only
  // transcript, so this is the guard that makes multi-process TUI use safe.
  // Registered on the same teardown funnel as everything else: the disposer
  // stops the heartbeat and removes the claim, so a clean exit frees its
  // sessions at once while a killed process is reclaimed by liveness.
  // A non-DSH session is in no DSH registry: the bound one is published under
  // its backend-qualified key (`claude:<id>`), so a second TUI refuses it.
  ctx.effect(() => startSessionMountHeartbeat(ctx, () => {
    const ref = rawChannel.sessionRef
    return ref.backendId === 'dsh' ? [] : [formatSessionRef(ref)]
  }))

  // Check in the background after startup settles + short idle delay so neither
  // registry latency nor built-in undici initialization competes with compose.
  // A failed/offline check is intentionally silent; `/update` remains manual.
  let updateCheckTimer: ReturnType<typeof setTimeout> | undefined
  const scheduleUpdateCheck = (): void => {
    if (exited || updateRequested || updateCheckTimer !== undefined) return
    updateCheckTimer = setTimeout(() => {
      updateCheckTimer = undefined
      if (exited || updateRequested) return
      void checkForTuiUpdate().then((update) => {
        if (update === undefined || exited || updateRequested) return
        const key = update.isStandalone ? 'update-standalone-available' : 'update-available'
        // A standalone release without a SHA256SUMS asset (published before the
        // checksum workflow landed) still updates, but the notice must say the
        // package's integrity cannot be verified — silent degradation is exactly
        // how the unverified-download window went unnoticed.
        const suffix = update.isStandalone && update.checksumUrl === undefined
          ? ` ${t('update-standalone-no-checksum')}`
          : ''
        notifyChannel(
          `${t(key, { current: update.current, latest: update.latest })}${suffix}`,
          { color: 'warning', timeoutMs: 12000 },
        )
      })
    }, 1500)
    updateCheckTimer.unref?.()
  }
  const pendingStartup = dshStartup ?? backendStartup
  if (pendingStartup !== undefined) void pendingStartup.then(scheduleUpdateCheck, scheduleUpdateCheck)
  else scheduleUpdateCheck()

  // If the surrounding tree goes down (reload, teardown), unmount the UI —
  // but flag it as teardown first so the settling waitUntilExit does not
  // run the user-exit sequence: no resume marker, no disposeRootAndExit,
  // the process stays alive and the recomposed tree re-mounts the TUI.
  // Hand back what the channel contributed to host registries on the way out:
  // the command registry scopes a registration to ITS own context, so the
  // skill commands (issue #86) would survive this exact recompose and the
  // re-mounted channel would find the names taken, freezing its menu.
  ctx.effect(() => () => {
    logMouseDebug('apply teardown')
    if (updateCheckTimer !== undefined) {
      clearTimeout(updateCheckTimer)
      updateCheckTimer = undefined
    }
    funnel.markTeardown()
    // Drop the crash backstop with this mount: a torn-down funnel cannot own
    // the process, so a later fatal error falls back to Node's default crash
    // instead of reaching a disposed ctx.
    registerProcessGuardFatalSink(undefined)
    if (exitSeam?.request === requestProcessExit) exitSeam.request = undefined
    rawChannel.releaseContributions()
    instance?.unmount()
  })

  /** The first frame's write, then stdout drained (bounded: a renderer that
   *  never draws must not hold the composition back). */
  const flushFirstFrame = async (): Promise<void> => {
    await Promise.race([firstFrame ?? Promise.resolve(), new Promise<void>(resolve => { setTimeout(resolve, 1000).unref() })])
    await new Promise<void>(resolve => { process.stdout.write('', () => { resolve() }) })
  }
  /**
   * Services composed after the mount: re-read what the screen took as values
   * at mount (Chat's stores, theme host, toast sink). The /settings section
   * follows its registry on its own (trackHostSettingsSection).
   */
  const refreshHostServices = (): void => {
    bindToastSink()
    if (!exited) instance?.rerender(buildTree())
  }
  if (entrySlot !== undefined) entrySlot.firstFrameFlushed = flushFirstFrame
  // The kernels without a dsh-tui row: no row to refresh the mounted screen,
  // so the slot does it.
  if (entrySlot !== undefined && !entrySlot.dsh) {
    entrySlot.composeSucceeded = () => { refreshHostServices() }
    entrySlot.composeFailed = (_error, logPath) => {
      if (exited || compositionFailed) return
      compositionFailed = true
      // No new session: the backend may have submitted the launch prompt
      // already. Do not present an unaudited profile as a healthy one, or
      // expose arbitrary plugin exceptions (which can include credentials).
      const zh = getLang() === 'zh'
      const title = zh ? '部分插件未能加载，当前会话保留' : 'Profile plugins failed to load; session retained'
      const hint = zh
        ? '如需跳过插件，重新启动时把 --no-dsh 放在首位。'
        : 'To skip plugins, put --no-dsh first on your next launch.'
      channel.pushLocal(title, logPath === undefined ? [hint] : [hint, logPath])
    }
  }

  if (entrySlot?.dsh === true) {
    entrySlot.composeSucceeded = () => { settleComposition(true) }
    entrySlot.composeFailed = (error, logPath) => {
      settleComposition(false)
      const reason = error instanceof Error ? error.message : String(error)
      logForDebugging(`dsh-tui: host composition failed (${reason})${logPath === undefined ? '' : ` — startup report: ${logPath}`}`)
      compositionFailed = true
      openDshSession = undefined
      // No DSH to open on: the failure row names the report and the ways out.
      const hint = logPath === undefined ? t('startup-compose-failed-hint') : t('startup-compose-failed-hint-log', { path: logPath })
      if (!dshStartupSettled) {
        if (dshUnavailableHint === undefined && !exited) {
          dshUnavailableHint = hint
          instance?.rerender(buildTree())
        }
        settleDshStartup?.reject(new StartupOpenError(reason.split('\n')[0] ?? reason, hint, { cause: error }))
        return
      }
      if (exited) return
      // The session may already be adopted (the audit runs after the tree
      // settled): a row that stays, not a toast.
      try {
        channel.pushLocal(t('startup-open-failed', { backend: backendLabel('dsh'), err: reason.split('\n')[0] ?? reason }), [hint])
      } catch {
      }
    }
    // The row's seams (presets, ask_user, approvals, the assembly filters)
    // live on the row and unload with it: a row that comes back mounts them again.
    const rowAttachment = createRowAttachment({
      closed: () => compositionFailed || exited,
      ready: () => channel.ready,
      mountSeams: async (dshCtx) => {
        await installPresets(dshCtx)
        const seams = mountDshQuestionSeams(dshCtx)
        if (seams.notice !== undefined) notifyChannel(seams.notice, { color: 'error' })
        if (seams.registration.kind === 'waterfall') {
          seams.registration.register(channel)
          if (!shadow && backendStart === undefined) observeQuestionWaits(dshCtx, uiMount, questionStore, approvalStore)
        }
        mountDshApprovals(dshCtx)
        refreshHostServices()
      },
      readConfig: (rowRuntimeConfig) => { rowFacts.config = configValues<Config>(rowRuntimeConfig as RuntimeConfig<Config>) },
      ended: () => channel.status === 'disposed',
      // The resume path reopens the session on the entry's own context, so
      // a later unload of the row can no longer take the agent along. It
      // runs as the entry's action: the row's activation only triggered it.
      reopen: async () => {
        const result = await outsideActivation(() => channel.resumeTo(channel.sessionId))
        if (result.ok) notifyChannel(t('session-reattached'))
      },
      failed: (error) => {
        logForDebugging(`dsh-tui: reopening the session after its row came back failed (${error instanceof Error ? error.message : String(error)})`)
      },
    })
    entrySlot.reattachDsh = rowAttachment.reattach
    entrySlot.attachDsh = async (rowCtx, rowRuntimeConfig) => {
      const dshCtx = rowCtx as Context
      // The composition failed (its row is on screen), or the process is
      // leaving (the root dispose waited for the Loader, which started this row).
      if (compositionFailed || exited) return
      try {
        const extensionsPreload = loadDshExtensions()
        const rowConfig = configValues<Config>(rowRuntimeConfig as RuntimeConfig<Config>)
        rowFacts.config = rowConfig
        startupRowPreset = rowConfig.preset
        await rowAttachment.mount(dshCtx)
        const rowRoute = { provider: rowConfig.provider, model: rowConfig.model }
        // The same startup/deployment split the plugin's own boot makes (issue #67).
        const { startupRoute: rowStartupRoute, deploymentRoute: rowDeploymentRoute } = startupRoutes(dshCtx, rowRoute)
        const openOnRow = (sessionId: string | undefined, openMeta: { cwd: string }) =>
          resolveAgent(dshCtx, sessionId, rowRoute, rowStartupRoute, rowDeploymentRoute, openMeta, rowConfig.preset)
        /** The opened agent is this screen's from now on; returns its route. */
        const takeOpened = async (
          opened: Awaited<ReturnType<typeof openOnRow>>,
          launchDirectory: string | null = null,
        ): Promise<NonNullable<typeof rowFacts.route>> => {
          agent = opened.agent
          await attachWorkspaceOwnership(dshCtx, opened.agent, launchDirectory)
          if (workspaceExtrasNotice.text !== undefined) {
            notifyChannel(workspaceExtrasNotice.text, { color: 'warning', timeoutMs: 10000 })
            delete workspaceExtrasNotice.text
          }
          rowFacts.route = opened.route ?? rowStartupRoute
          return rowFacts.route
        }
        // `/new` after a failed startup open: DSH's create path on this row.
        openDshSession = async cwd => {
          const created = await openOnRow(undefined, { cwd })
          await takeOpened(created)
          refreshLastRunRecord()
          return createDshSession(dshCtx, { agent: created.agent, handle: created.handle }, { screenOutlivesContext: true })
        }
        // The entry mounted on rebuilt defaults: the row's own `workspace` /
        // `cwd` decide the session directory, with `apply`'s precedence. A
        // provider-URI target resolves now that the providers exist.
        const rowWorkspace = rowConfig.workspace ?? requestedWorkspace
        let startupMeta = { cwd: resolveSessionCwd(rowConfig.cwd) }
        if (rowWorkspace !== undefined) {
          if (initialWorkspace !== undefined && rowWorkspace === requestedWorkspace) {
            startupMeta = meta
          } else {
            const workspaces = getHostWorkspaceRuntime(dshCtx.get('tuiWorkspaces'))
            const target = workspaces === undefined ? undefined : await workspaces.resolve(rowWorkspace)
            if (target === undefined) throw new Error(unsupportedWorkspaceTarget(rowWorkspace))
            startupMeta = { cwd: target.cwd }
          }
        }
        // A revoked target (the safe-mode retry's warning path) cold-starts here too.
        const rowSessionId = resumeTarget.kind === 'revoked'
          ? undefined
          : rowConfig.sessionId ?? resumeTargetFromArgv(cmdlineArgsOf(dshCtx) ?? process.argv.slice(2))
        const opened = await openOnRow(rowSessionId, startupMeta)
        const session = createDshSession(dshCtx, { agent: opened.agent, handle: opened.handle }, { screenOutlivesContext: true })
        // The composition failed while this opened: close the unadoptable session.
        if (compositionFailed) {
          await session.dispose().catch(() => undefined)
          return
        }
        const route = await takeOpened(opened, startupMeta.cwd)
        loadedAttachDsh ??= (await extensionsPreload).attachDshExtensions
        settleDshStartup?.resolve({
          session,
          history: [],
          route,
          ...(opened.agentPreset === undefined ? {} : { agentPreset: opened.agentPreset }),
        })
        refreshLastRunRecord()
      } catch (error) {
        logForDebugging(`dsh-tui: DSH session failed to open (${error instanceof Error ? error.message : String(error)})`)
        // A composition that fails reports itself (its row names the report).
        if (!await compositionSettled) return
        settleDshStartup?.reject(error)
      }
    }
  }

  // The TUI is the front door: when the user unmounts it (Ctrl+C), dispose
  // the app tree and exit the process. The rejection handler covers
  // error-driven unmounts — without it a rejected exitPromise became an
  // unhandled rejection instead of a clean exit. A teardown-driven settle
  // is swallowed by the funnel (issue #12).
  void instance.waitUntilExit().then(handleExit, handleExit)
}

function unsupportedWorkspaceTarget(target: string): string {
  return `dsh-tui: unsupported or unavailable workspace target: ${target}`
}

function createLazyPluginInstallEntry(
  ctx: Context,
  options: { readonly profileName?: string | undefined; readonly ownVersion?: string | undefined },
): (args: string, sink: PluginInstallSink) => PluginInstallFlow | undefined {
  return (args, sink) => {
    const trimmed = args.trim()
    const [sub, ...rest] = trimmed.split(/\s+/)
    if (sub !== 'install' || rest.join(' ') === '') return undefined
    if (pluginManagerOf(ctx) === undefined) return undefined
    const fallbackRequestId = newInstallRequestId()
    let realFlow: PluginInstallFlow | undefined
    let flowPromise: Promise<PluginInstallFlow | undefined> | undefined
    let disposed = false
    const loadFlow = (): Promise<PluginInstallFlow | undefined> => {
      if (flowPromise === undefined) {
        flowPromise = import('./plugin-install.js')
          .then(({ createPluginInstallEntry }) => {
            const flow = createPluginInstallEntry(ctx, options)(args, sink)
            if (flow !== undefined) {
              realFlow = flow
              if (disposed) flow.dispose()
            }
            return flow
          })
          .catch(error => {
            flowPromise = undefined
            throw error
          })
      }
      return flowPromise
    }
    const doneStep: PluginInstallStep = { kind: 'done' }
    return {
      get requestId() { return realFlow?.requestId ?? fallbackRequestId },
      async begin() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.begin()
      },
      async confirm() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.confirm()
      },
      async grant() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.grant()
      },
      async approve(builds) {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.approve(builds)
      },
      async acceptRisk() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.acceptRisk()
      },
      async cancel() {
        const flow = await loadFlow()
        return flow === undefined ? doneStep : await flow.cancel()
      },
      dispose() {
        disposed = true
        realFlow?.dispose()
      },
    }
  }
}

function createLazyPluginManageEntry(
  ctx: Context,
  options: { readonly profileName?: string | undefined },
): (args: string, sink: PluginManageSink) => PluginManageFlow | undefined {
  return (args, sink) => {
    const trimmed = args.trim()
    const [sub, ...rest] = trimmed.split(/\s+/)
    if ((sub !== 'remove' && sub !== 'enable' && sub !== 'disable') || rest.join(' ') === '') return undefined
    if (pluginManagerOf(ctx) === undefined) return undefined
    let realFlow: PluginManageFlow | undefined
    let flowPromise: Promise<PluginManageFlow | undefined> | undefined
    let disposed = false
    const loadFlow = (): Promise<PluginManageFlow | undefined> => {
      if (flowPromise === undefined) {
        flowPromise = import('./plugin-manage.js')
          .then(({ createPluginManageEntry }) => {
            const flow = createPluginManageEntry(ctx, options)(args, sink)
            if (flow !== undefined) {
              realFlow = flow
              if (disposed) flow.dispose()
            }
            return flow
          })
          .catch(error => {
            flowPromise = undefined
            throw error
          })
      }
      return flowPromise
    }
    const doneStep: PluginManageStep = { kind: 'done' }
    return {
      async begin() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.begin()
      },
      async confirm() {
        const flow = await loadFlow()
        return flow === undefined || disposed ? doneStep : await flow.confirm()
      },
      dispose() {
        disposed = true
        realFlow?.dispose()
      },
    }
  }
}

/**
 * Attach to an existing agent, resume a persisted session (`dsh-tui --resume`
 * feeds the id through `config.sessionId`), or create a fresh one. Resume
 * goes through the DSH persistence seam (`ctx.agents.resume` reads the
 * session log written by dsh-session-persistence-jsonl); a missing artifact
 * or unmounted backend falls back to a fresh session, as does a plain boot
 * without a session id.
 *
 * Preset composition (issue #8): a create resolves the requested preset
 * (`DSH_TUI_PRESET` over the persisted `/preset` choice over the cordis.yml
 * default over the roster default) and mounts it in the factory's setup hook;
 * a resume re-mounts the preset the session's own log records. Without the
 * roster both paths behave as before presets existed.
 *
 * Model route (issues #14/#30/#67): a create adopts the caller's atomically
 * resolved route (validated against the adapter catalog below); a resume
 * prefers the route the target session's own records carry and falls back to
 * a COMPLETE cordis.yml route — a provider-only pin must not half-override
 * the session's route, and the static route is only the deployment default.
 */
/**
 * The startup route and the deployment route a rejected preference falls back
 * to (issue #67): the persisted `/model` pick wins whole, else a complete
 * cordis.yml route, else Harness's agent-default-model selection — never the
 * lock the user's own pick replaced, never a half-pinned config.
 */
function startupRoutes(ctx: Context, configuredRoute: { provider?: string; model?: string }): { startupRoute: ReturnType<typeof resolveModelRoute>; deploymentRoute: ReturnType<typeof resolveModelRoute> } {
  const selected = (ctx.get('agentDefaultModel') as {
    currentSelection?(): { provider?: unknown; model?: unknown }
  } | undefined)?.currentSelection?.()
  const harnessDefault = typeof selected?.provider === 'string' && selected.provider.length > 0
    && typeof selected.model === 'string' && selected.model.length > 0
    ? { provider: selected.provider, model: selected.model }
    : undefined
  return {
    startupRoute: resolveModelRoute(configuredRoute, readModelPref(), harnessDefault),
    deploymentRoute: resolveModelRoute(configuredRoute, undefined, harnessDefault),
  }
}

async function resolveAgent(
  ctx: Context,
  requestedSessionId: string | undefined,
  configuredRoute: { provider?: string; model?: string },
  startupRoute: ModelRoute,
  deploymentRoute: ModelRoute,
  meta: { cwd: string },
  configuredPreset?: string,
): Promise<{ agent: Agent; handle?: AgentHandle; agentPreset?: string; route?: ModelRoute }> {
  // Deployment fallback (issue #67): a resumed session continues on the route
  // its own request/header records carry (issue #30) — the route it actually
  // ran is more specific than any static config — and only a session that
  // records none adopts the complete cordis.yml route. The recorded route is
  // ALSO fed back into agentOptions (not just the status line): a resume
  // whose cordis.yml pins only `provider` would otherwise leave
  // agentOptions.model undefined, which breaks the `{{model}}` persona
  // variable for the resumed agent's own assembly and for every subagent it
  // spawns (dsh-subagent inherits `parent.options.model`).
  const resumeRoute = explicitModelRoute(configuredRoute) ?? deploymentRoute
  if (requestedSessionId !== undefined) {
    const resumeId = SessionId(requestedSessionId)
    const existing = ctx.agents.get(resumeId)
    if (existing !== undefined) {
      return { agent: existing, agentPreset: runningPresetOf(existing.session) }
    }
    // The launch-time counterpart of the in-session `/resume` claim
    // (`channel/session-resume.ts`), and it has to happen before ANY await:
    // without it `dsh-tui --resume <id>` mounts the log purely because the user
    // asked for it, so a second terminal doing the same joins the first and
    // both interleave writes into one append-only transcript. The mount
    // publisher cannot cover this — it publishes the set, it never refuses a
    // mount — so the claim is the only place the refusal can come from.
    //
    // Every failure refuses. "The ledger was busy" and "the ledger could not be
    // read" are not evidence that the session is free, and a boot that guesses
    // the wrong way here interleaves two writers into one append-only log —
    // the one outcome nothing downstream can repair. A genuinely read-only home
    // therefore costs a `--resume` refusal, which is loud and fixable, instead
    // of silent corruption.
    const reserved = await reserveMount(requestedSessionId)
    if (!reserved.ok) {
      if (reserved.reason === 'occupied') {
        throw new Error(
          `dsh-tui: cannot resume session "${requestedSessionId}": it is mounted by another TUI terminal ` +
          `(pid ${reserved.holders[0] ?? 0}) — two processes driving one session log would corrupt it. ` +
          'Close that terminal, or drop --resume to start a fresh session.',
        )
      }
      if (reserved.reason === 'busy') {
        throw new Error(
          `dsh-tui: cannot resume session "${requestedSessionId}": another process is holding the ` +
          'session mount ledger right now, so its occupancy could not be checked. Retry in a moment.',
        )
      }
      throw new Error(
        `dsh-tui: cannot resume session "${requestedSessionId}": its occupancy could not be verified ` +
        `(${reserved.detail}). Refusing rather than risk two processes writing one session log. ` +
        'If that file is damaged, remove it (and the matching .lock) while no other TUI is running, ' +
        'or drop --resume to start a fresh session.',
      )
    }
    // The reservation spans the awaits below: the agent only appears in the
    // registry once `agents.resume` returns, and a publisher beat landing in
    // between would otherwise drop the claim this boot just committed.
    const reservation = reserved.reservation
    try {
      // Compat boundary: register vouched-for legacy event types before the
      // strict read path (issue #153) — same seam as the /resume picker,
      // here for the launch-time --resume flow. In-process only.
      ensureLegacySessionEventTypes()
      // The resumed session keeps the preset its log records (last
      // `agent-preset/selected` wins over the creation header), never the
      // caller's current preference. Read preset and route in a single log pass.
      const { preset: persisted, route: recorded } = await resolvePersistedSessionMetadata(ctx, resumeId)
      const composed = await composePreset(ctx, persisted, 'recorded')
      const resumeOptions = {
        provider: recorded?.provider ?? resumeRoute?.provider,
        model: recorded?.model ?? resumeRoute?.model,
      }
      const resumed = await ctx.agents.resume({
        resumeSessionId: resumeId,
        agentOptions: resumeOptions,
        ...(composed.setup === undefined ? {} : { setup: composed.setup }),
      })
      // Status-line route on resume: the route the session actually
      // continues on — its own request/header record, else the complete
      // cordis.yml deployment route (a bare log that pins none falls back to
      // the startup resolution, best effort).
      return {
        agent: resumed.agent,
        handle: resumed,
        agentPreset: composed.agentPreset,
        route: recordedModelRoute(snapshotLiveSessionEvents(resumed.agent.session)) ?? resumeRoute,
      }
    } catch (error) {
      // A claim says "this process is driving the log". A resume that never
      // mounted must not leave one behind for a peer to see and refuse.
      reservation.abandon()
      // A launch-time --resume is an explicit request: silently substituting a
      // fresh session presents a cold conversation as the resumed one (the
      // "resume did nothing" failure mode — the warn below never reached a
      // terminal). Fail the boot loudly instead; the loader surfaces this to
      // stderr. The in-session /resume picker has its own error path.
      const reason = error instanceof Error ? error.message : String(error)
      if (error instanceof ChatPresetUnavailableError) {
        // Startup shows one truncated reason followed by the /new hint.
        throw new Error(`${reason} (${requestedSessionId})`, { cause: error })
      }
      // The preset's setup also runs inside `agents.resume`, so the same disabled
      // Host row fails here; name it instead of blaming the session log (#1842).
      const hostService = describeMissingHostService(ctx, reason)
      if (hostService !== undefined) {
        // The diagnostic goes first: the startup notice (`onOpenFailed` in
        // channel/core/compose.ts) keeps only the first line, so a diagnostic
        // appended after the cause would never reach the TUI (issue #1842).
        // The recovery hint rides the second notice row via StartupOpenError.
        // It leads with both exits, so a narrow window truncates the package
        // name instead of /kernel and /quit.
        throw new StartupOpenError(
          `${hostService.detail}\ndsh-tui: cannot resume session "${requestedSessionId}": ${reason}`,
          t('startup-host-row-disabled-hint', { pkg: hostService.packageName }),
          { cause: error },
        )
      }
      throw new Error(
        `dsh-tui: cannot resume session "${requestedSessionId}": ${reason} — ` +
        'the stored log is unreadable or corrupt; no fresh session was started instead. ' +
        'Drop --resume to start fresh, or repair the session log first.',
        { cause: error },
      )
    } finally {
      // The reservation only has to outlive the mount. From here the agent is
      // in the registry, which is what the publisher derives the set from.
      reservation.settle()
    }
  }
  const sessionId = SessionId(randomUUID())
  // Fresh-session preset precedence (issue #8): the DSH_TUI_PRESET launch
  // instruction, then the persisted `/preset` choice (the standing user
  // default), then the cordis.yml value as the deployment default, then the
  // roster default. The pref is migrated only when it was the effective
  // source — an override must not rewrite the remembered id.
  const presetOverride = presetOverrideFromEnv()
  const presetPref = readPresetPref()
  // Fresh-session route precedence (issues #14/#30/#67): resolved atomically
  // by the caller (the persisted `/model` choice > a complete cordis.yml route
  // > the harness default), then validated against the adapter catalog — a
  // stale persisted choice falls back to the deployment route wholesale
  // instead of reaching the server as an unknown model name.
  const llm = ctx.get('llm') as
    | { listModels(provider: string): Promise<readonly { id: string }[]> }
    | undefined
  // Reserve the fresh id before the factory, exactly like the in-session
  // creates: from the moment `agents.create` returns this process holds the
  // only write handle on a log the publisher has not named yet. Preset
  // composition, route validation and mount reservation are independent.
  const [composed, { route, rejected }, bootReserved] = await Promise.all([
    composePreset(ctx, presetOverride ?? presetPref ?? configuredPreset),
    validateModelRoute(llm, startupRoute, deploymentRoute),
    reserveMount(String(sessionId)),
  ])
  if (presetOverride === undefined && !migratePresetPref(presetPref, composed.agentPreset)) {
    ctx.logger.warn(
      `dsh-tui: resolved preset preference "${presetPref}" as "${composed.agentPreset}" but could not persist the migrated id`,
    )
  }
  if (rejected !== undefined) {
    ctx.logger.warn(
      `dsh-tui: model route ${rejected.provider}/${rejected.model} is not advertised by provider "${rejected.provider}"; falling back to ${route.provider}/${route.model}`,
    )
  }
  if (!bootReserved.ok && bootReserved.reason !== 'occupied') {
    ctx.logger.warn(`dsh-tui: could not announce the new session in the mount ledger: ${bootReserved.reason}`)
  }
  const bootReservation = bootReserved.ok ? bootReserved.reservation : undefined
  let created: Awaited<ReturnType<typeof ctx.agents.create>>
  try {
    created = await createFreshAgent(ctx, ctx.agents, {
      sessionId,
      meta: {
        ...meta,
        // Durable header value: a later resume re-mounts exactly this preset.
        ...(composed.agentPreset === undefined ? {} : { agentPreset: composed.agentPreset }),
      },
      agentOptions: route,
      ...(composed.setup === undefined ? {} : { setup: composed.setup }),
    })
  } catch (error: unknown) {
    bootReservation?.abandon()
    // Fail loud with the reason on stderr — a dead TUI with no message is
    // the worst outcome for a misconfigured leaf (unknown provider/model).
    const message = error instanceof Error ? error.message : String(error)
    // When the row providing a Host service is disabled, the preset fails here
    // naming only the service; point at the disabled row and how to bring it
    // back instead (issue #1842).
    const hostService = describeMissingHostService(ctx, message)
    const failure = `dsh-tui: failed to create agent (provider=${route.provider}, model=${route.model}): ${message}`
    // The diagnostic goes first: the in-session `/new` path (openDshSession)
    // surfaces this message in a one-line toast, which would otherwise show only
    // the wrapped cause and drop the row name. `/new` never reads the hint; only
    // the startup path renders `StartupOpenError.hint`, as the second notice row
    // (`onOpenFailed` in channel/core/compose.ts). The hint leads with both
    // exits, so a narrow window truncates the package name instead.
    throw hostService === undefined
      ? new Error(failure, { cause: error })
      : new StartupOpenError(
        `${hostService.detail}\n${failure}`,
        t('startup-host-row-disabled-hint', { pkg: hostService.packageName }),
        { cause: error },
      )
  }
  bootReservation?.settle()
  return { agent: created.agent, handle: created, agentPreset: composed.agentPreset, route }
}


/**
 * Distinguish a user-driven exit from a cordis context teardown (issue #12).
 *
 * Both paths settle the Ink instance's exit promise, but only a user exit
 * (`/exit`, double Ctrl+C, render crash) may leave the process. A teardown —
 * the DSH launcher's boot-time recompose disposes every entry once — must
 * only unmount the UI: the recomposed tree re-runs `apply` and mounts a
 * fresh instance, so exiting here would kill the process mid-recompose
 * (the "flash back to bash with no error" symptom).
 *
 * `markTeardown` must run before the unmount that settles the exit promise
 * (the settle reaches `handleExit` through a microtask, so a same-tick flag
 * is always observed). Exported for scripts/verify-teardown-exit.tsx.
 */
export function createExitFunnel(deps: { onUserExit: (error?: unknown) => void }): {
  /**
   * Settle the exit once.
   * @returns true when this call ran the user-exit path (the funnel now owns
   *  the process), false when it was already settled or the tree is being
   *  torn down. A process-level crash backstop must fall back to Node's
   *  default crash on false instead of swallowing the error.
   */
  handleExit: (error?: unknown) => boolean
  markTeardown: () => void
} {
  let exited = false
  let teardown = false
  return {
    markTeardown: () => {
      teardown = true
    },
    handleExit: (error?: unknown) => {
      if (teardown) return false
      if (exited) return false
      exited = true
      deps.onUserExit(error)
      return true
    },
  }
}

/**
 * The exit funnel's crash tail, separate so scripts/verify-shutdown-fallback
 * can drive it with failing sinks:
 *
 *  - Diagnostics (serialization and every log sink) may fail: a throwing
 *    getter or Proxy trap on the error, or a sink that throws, falls back to
 *    unserializableCrashDetail and one more logging attempt. The funnel latch
 *    is already set here, so an exception escaping would skip the rest.
 *  - The resume markers (and the last-run record, via writeResumeMarkers)
 *    and the terminal cleanup (finish, then disposeRootAndExit(1)) always
 *    run, whatever happened to the diagnostics.
 */
export interface CrashExitDeps {
  /** The crash value itself (may be hostile: throwing getters, Proxy traps). */
  readonly error: unknown
  /** Serializer override (verify fault injection); default serializeCrashDetail. */
  readonly serialize?: (error: unknown) => CrashDetail
  /** One-line error log (ctx.logger.error). */
  readonly logError: (message: string) => void
  /** crash.log append (appendCrashLog). */
  readonly appendLog: (detail: CrashDetail) => void
  /** restart.log one-line event (logRestartEvent). */
  readonly logRestart: (event: string, data?: Record<string, unknown>) => void
  /** Debug log (logForDebugging). */
  readonly logDebug: (message: string, data?: Record<string, unknown>) => void
  /** Resume markers; best effort, isolated from the diagnostics' fate. */
  readonly writeResumeMarkers: () => void
  /** MUST-RUN terminal cleanup + exit(1) handoff (finishExit + dispose). */
  readonly finish: (crashLine: string) => void
}

export function runCrashExit(deps: CrashExitDeps): void {
  let detail: CrashDetail
  try {
    detail = (deps.serialize ?? serializeCrashDetail)(deps.error)
    deps.logError(`dsh-tui: exit after error: ${detail.summary}`)
    deps.appendLog(detail)
    deps.logRestart('crash', { summary: detail.summary, ...(detail.digest === undefined ? {} : { digest: detail.digest }) })
    deps.logDebug('dsh-tui: crash detail', { crash: detail.text })
  } catch {
    // Ultimate degradation: fixed literals only — never re-read the throwable,
    // never re-run the sink chain beyond one best-effort attempt.
    detail = unserializableCrashDetail()
    try {
      deps.logError(`dsh-tui: exit after error: ${detail.summary}`)
      deps.appendLog(detail)
      deps.logRestart('crash', { summary: detail.summary })
    } catch {
      // Nothing left to try — the cleanup below still must run.
    }
  }
  try {
    deps.writeResumeMarkers()
  } catch {
    // Resume persistence is best effort and must never block the exit.
  }
  deps.finish(`dsh-tui crashed: ${detail.message}`)
}

/** None where the root has no `ctx.agents` (before DSH composes, or a non-DSH kernel). */
function dshAgentOn(ctx: Context, agentId: string): Agent | undefined {
  return (ctx.get('agents') as { get(id: ReturnType<typeof SessionId>): Agent | undefined } | undefined)?.get(SessionId(agentId))
}

/**
 * The crash tail's resume markers (exported for scripts/verify-shutdown-fallback).
 * Leaves the marker a clean exit would, never CLEARS one.
 */
export function writeCrashResumeMarkers(deps: {
  readonly ctx: Context
  /** The non-DSH backend startup; undefined on the DSH kernel. */
  readonly backendStart: {
    persisted(sessionId: string, rows: readonly { readonly kind: string }[]): boolean
    readonly sessionPrefs: { setLastSession(sessionId: string): void }
  } | undefined
  readonly channel: {
    readonly agentId: string
    readonly pending: readonly unknown[]
    readonly rows: readonly { readonly kind: string }[]
  }
  readonly startupAgent: Agent | undefined
  readonly writeResumeTarget: (sessionId: string) => void
  readonly refreshLastRunRecord: () => void
}): void {
  const { ctx, backendStart, channel } = deps
  if (backendStart === undefined) {
    if (isExitResumable({
      pendingCount: channel.pending.length,
      liveAgent: dshAgentOn(ctx, channel.agentId),
      startupAgent: deps.startupAgent,
    })) {
      deps.writeResumeTarget(channel.agentId)
    }
  } else if (backendStart.persisted(channel.agentId, channel.rows)) {
    // Non-DSH sessions use their backend preference as the launcher marker.
    backendStart.sessionPrefs.setLastSession(channel.agentId)
  }
  deps.refreshLastRunRecord()
}

/**
 * Whether a user exit should leave the resume marker (and print the resume
 * hint). Must be judged against the LIVE session behind the channel, not the
 * boot-time agent apply() captured: /resume, /new and /model swap the active
 * agent (channel.agentId follows, the old handle is disposed), so the
 * captured reference can point at a stale session — wiping a marker the
 * resume path just wrote (boot empty → /resume into history) or rewriting it
 * to a fresh empty session (boot with history → /new). `liveAgent` is the
 * registry lookup of channel.agentId; it falls back to the captured agent
 * when the lookup misses. Exported for scripts/verify-exit-resume-marker.
 */
export function isExitResumable(deps: {
  pendingCount: number
  liveAgent: Agent | undefined
  /** Undefined when the session runs on a non-DSH backend: its id is never
   *  a DSH resume target. */
  startupAgent: Agent | undefined
}): boolean {
  const agent = deps.liveAgent ?? deps.startupAgent
  if (agent === undefined) return false
  if (isUnstoredFreshSession(agent.session)) return false
  return (
    deps.pendingCount > 0 ||
    snapshotLiveSessionEvents(agent.session).some(
      event => event.type === 'user/message' && event.data.source.kind === 'user',
    )
  )
}

type InkShutdownState = {
  detachForShutdown?: () => void | Promise<void>
  /**
   * Full stdin detach for the /update child handoff (issues #284/#307):
   * removes the readable/data listeners and pauses the pump so the
   * lingering parent stops racing the restarted TUI for keypresses.
   */
  detachStdinForHandoff?: () => void
  /** Drain pending stdin bytes; the exit funnel re-drains after cleanup. */
  drainStdin?: () => void
  frontFrame?: { cursor?: { x: number; y: number } }
  displayCursor?: { x: number; y: number } | null
}

/**
 * Finish terminal I/O before handing control to a process-level exit action.
 * Exported for scripts/verify-shutdown-fallback.
 */
export async function finishExit(
  ctx: Context,
  instance: Awaited<ReturnType<typeof render>> | undefined,
  fullscreen: boolean,
  notice: string | undefined,
  stderrNotice: string | undefined,
  done: () => void,
  options: {
    keepAltScreen?: boolean
    /** Explicit renderer lease for legacy wrappers that replace unmount(). */
    shutdownInput?: ShutdownInput
  } = {},
): Promise<void> {
  const input = options.shutdownInput ?? getShutdownInput(instance)
  try {
    // Resolve the Ink runtime twice: the instances map is keyed by stdout
    // identity, so a replaced/overridden stdout misses it; the render()
    // handle is the caller's own instance and always matches (issue #522 —
    // a missed lookup skipped detachForShutdown, leaving the stdin pump,
    // TTY handlers and querier alive so the self-heal probe re-wrote
    // ENABLE_MOUSE_TRACKING after DISABLE_MOUSE_TRACKING had been sent).
    const mapped = instances.get(input?.stdout ?? process.stdout)
    const fromMap = input === undefined || mapped?.shutdownInput === input
      ? readInkShutdownState(mapped)
      : undefined
    const fromHandle = instance === undefined ? undefined : readInkShutdownState(instance)
    // A handle that exposes neither detach hook is not an Ink runtime we can
    // latch (e.g. the fake render handles in shutdown regressions) — treat it
    // as a lookup miss so the full-unmount fallback below can still run.
    const runtime = fromMap ?? (
      fromHandle?.detachForShutdown === undefined && fromHandle?.detachStdinForHandoff === undefined
        ? undefined
        : fromHandle
    )
    if (runtime === undefined) {
      ctx.logger.debug('dsh-tui: Ink runtime unavailable during shutdown; using generic terminal cleanup')
      if (instance !== undefined) {
        ctx.logger.debug('dsh-tui: Ink shutdown using full unmount as the terminal-restore fallback')
        // Lookup-miss (custom stdout embedders / detach-less handles): the
        // registry cannot hand us the detach hooks, so run the full Ink
        // unmount first. It restores raw mode, alt screen and listeners
        // synchronously before the notice below is written — the process
        // must never hand a broken terminal back to the shell.
        try {
          instance.unmount()
        } catch {
          ctx.logger.debug('dsh-tui: Ink shutdown unmount fallback failed; continuing with generic terminal cleanup')
        }
      }
    } else if (fromMap === undefined) {
      ctx.logger.debug('dsh-tui: Ink runtime resolved from the render handle (instances map missed); detaching')
    }
    const cursor = fullscreen ? '' : cursorMoveToFrameEnd(runtime)

    try {
      await runtime?.detachForShutdown?.()
      // The /update continuation spawns children that inherit this stdin;
      // strip the readable pump so the parent cannot swallow their input
      // (issues #284/#307). Harmless on plain exits — the process exits
      // right after this cleanup anyway.
      runtime?.detachStdinForHandoff?.()
    } catch {
      ctx.logger.debug('dsh-tui: Ink shutdown detach failed; continuing with generic terminal cleanup')
    }
    // Kernel-switch handoff (see handoffAck.ts):
    //  - keepAltScreen: the old process stays in the alternate screen across
    //    the spawn; it clears it and writes the switch notice there.
    //  - ownsAltScreenExit() false: this is a replacement exiting before its
    //    first frame, and the old process will close the alternate screen.
    const exitAlt = fullscreen && !(options.keepAltScreen === true) && ownsAltScreenExit() ? EXIT_ALT_SCREEN : ''
    const cleanup = [
      ESU,
      exitAlt,
      cursor,
      DISABLE_MOUSE_TRACKING,
      DISABLE_MODIFY_OTHER_KEYS,
      DISABLE_KITTY_KEYBOARD,
      DISABLE_WIN32_INPUT_MODE,
      DFE,
      DBP,
      SHOW_CURSOR,
      CLEAR_ITERM2_PROGRESS,
      supportsTabStatus() ? wrapForMultiplexer(CLEAR_TAB_STATUS) : '',
    ].join('')
    const suffix = notice === undefined ? '' : `${notice}\n`
    const restoreFrame = options.keepAltScreen === true ? '\x1b[2J\x1b[H' : ''
    // A replacement may already own the terminal. Its modes and frame must
    // survive old-root disposal; a stale exit notice also belongs to that root.
    if (input?.ownsInput() !== false) {
      await writeStream(input?.stdout ?? process.stdout, `${restoreFrame}${cleanup}\r\n${suffix}`)
    }
    // Re-drain AFTER the cleanup sequences have landed (#507): terminal
    // replies and mouse packets already in flight when the exit started
    // keep arriving while cleanup is being written — the detach-time drain
    // cannot see them. Unconsumed at process exit they land in the shell's
    // input queue (DECRPM/DA1/XTVERSION garbage pasted into the prompt).
    // 150ms settle covers reply RTT on slow links (ssh/ghostty is #522's
    // environment; 50ms proved too tight there) while staying well inside
    // the exit window the user already waits through.
    await new Promise<void>(resolve => setTimeout(resolve, 150))
    if (input !== undefined) input.drain()
    else runtime?.drainStdin?.()
    if (stderrNotice !== undefined && input?.ownsInput() !== false) {
      await writeStream(process.stderr, `\n${stderrNotice}\n`)
    }
  } catch {
    try {
      ctx.logger.debug('dsh-tui: terminal cleanup failed; continuing with process shutdown')
    } catch { /* a failed diagnostic must not swallow the exit action */ }
  }
  input?.release()
  // Filesystem-only: the exported clipboard images live in a per-process
  // temp directory that nothing else removes.
  removeClipboardImageDir()
  done()
}

function readInkShutdownState(value: unknown): InkShutdownState | undefined {
  if (value === null || typeof value !== 'object') return undefined
  const candidate = value as Record<string, unknown>
  if (candidate.detachForShutdown !== undefined && typeof candidate.detachForShutdown !== 'function') return undefined
  if (candidate.detachStdinForHandoff !== undefined && typeof candidate.detachStdinForHandoff !== 'function') return undefined
  if (candidate.drainStdin !== undefined && typeof candidate.drainStdin !== 'function') return undefined
  if (candidate.frontFrame !== undefined && !isFrameState(candidate.frontFrame)) return undefined
  if (candidate.displayCursor !== undefined && candidate.displayCursor !== null && !isCursorState(candidate.displayCursor)) return undefined
  return value as InkShutdownState
}

function isFrameState(value: unknown): value is { cursor?: { x: number; y: number } } {
  if (value === null || typeof value !== 'object') return false
  const cursor = (value as Record<string, unknown>).cursor
  return cursor === undefined || isCursorState(cursor)
}

function isCursorState(value: unknown): value is { x: number; y: number } {
  if (value === null || typeof value !== 'object') return false
  const cursor = value as Record<string, unknown>
  return typeof cursor.x === 'number' && typeof cursor.y === 'number'
}

function cursorMoveToFrameEnd(runtime: InkShutdownState | undefined): string {
  const frame = runtime?.frontFrame?.cursor
  if (frame === undefined) return ''
  const parked = runtime?.displayCursor ?? frame
  return cursorMove(frame.x - parked.x, frame.y - parked.y)
}

function writeStream(stream: NodeJS.WriteStream, data: string): Promise<void> {
  if (data.length === 0) return Promise.resolve()
  return new Promise(resolve => {
    let settled = false
    const finish = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    const timer = setTimeout(finish, 1000)
    timer.unref()
    try {
      stream.write(data, () => {
        clearTimeout(timer)
        finish()
      })
    } catch {
      clearTimeout(timer)
      finish()
    }
  })
}

/**
 * Restart the TUI in place and resume the same session — the `/restart`
 * tail of `/reload`: the soft reload cannot re-read boot-time-only state
 * (cordis.yml root config, frozen fullscreen layout, newly built code), so
 * /restart respawns the process with the original argv through the same
 * terminal handoff the /update path uses, minus the installation step.
 * The resume contract is dual-written (env + resume.txt) before this runs.
 */
/**
 * The tail of a failed restart / update notice: how to resume the session —
 * or nothing, when there is none to resume (a backend session the CLI never
 * persisted hands over an empty id: a hint without an id would mislead).
 */
function preservedSessionTail(sessionId: string, hint: (sessionId: string) => string): string {
  return sessionId === '' ? '\n\n' : ` Your session is preserved — resume with:\n${hint(sessionId)}\n\n`
}

/**
 * The entry's signals while following a replacement: SIGTERM is forwarded;
 * SIGINT/SIGHUP already reach it through the process group. A replacement
 * that dies by a termination signal ends this process the same way.
 */
function superviseReplacement<T extends TuiRestartOptions>(exitSeam: ProcessExitSeam | undefined, options: T): T {
  if (exitSeam === undefined) return options
  let replacement: { kill(signal: NodeJS.Signals): boolean } | undefined
  exitSeam.request = request => {
    if (replacement === undefined) return 'refused'
    const forwarded = request.kind === 'signal' && request.signal === 'SIGTERM'
    if (forwarded) replacement.kill('SIGTERM')
    logRestartEvent('supervisor: exit request while following the replacement', request.kind === 'signal' ? { signal: request.signal, forwarded } : { code: request.code })
    return 'supervising'
  }
  return {
    ...options,
    onSpawn: child => { replacement = child },
    onTerminationSignal: signal => {
      if ((TERMINATION_SIGNALS as readonly string[]).includes(signal)) dieBySignal(signal as TerminationSignal)
    },
  }
}

function runRestart(ctx: Context, profile: string | undefined, sessionId: string, hint: (sessionId: string) => string = id => resumeCommand(profile, id), options: TuiRestartOptions = {}, exitSeam?: ProcessExitSeam): void {
  logRestartEvent('runRestart: entered, disposing cordis root')
  // A wedged turn makes the root dispose wait forever: the agent teardown
  // waits for the loop to reach quiescence, and a tool that ignores its
  // AbortSignal never settles (dsh-agent-loop drains every dispatched tool on
  // abort). Spawning the replacement then would race this process for the
  // session mount, so the only honest answer is the resume hint the user can
  // run after this process is gone.
  // Held texts no replacement took (a stall, a failed spawn) stay on disk for
  // the resume command, which names their file; without a session to resume
  // they go. A replacement that ran took them already.
  const dropHeldInputs = (): void => { takeHeldInputs({ ...options.env }) }
  const resumeLine = (id: string): string => heldInputsResumeCommand(hint(id), options.env)
  const ended = (): string => {
    if (sessionId === '') dropHeldInputs()
    return preservedSessionTail(sessionId, resumeLine)
  }
  const stalled = (): void => {
    writeHandoffNotice(`\ndsh-tui restart timed out while stopping the current turn.${ended()}`)
    process.exit(1)
  }
  disposeRootAndThen(ctx, () => {
    logRestartEvent('runRestart: root disposed, starting restartTui')
    const supervision = superviseReplacement(exitSeam, options)
    // The React tree stays mounted while supervising, so a late UI read of the
    // ended channel is logged instead of crashing the supervisor.
    addProcessErrorAbsorber(error => {
      if (!(error instanceof Error) || error.message !== CHANNEL_UI_LIFETIME_ENDED) return false
      logRestartEvent('supervisor: late UI read after dispose ignored', { at: error.stack?.split('\n').slice(1, 4).map(line => line.trim()).join(' | ') })
      return true
    })
    void restartTui(sessionId, supervision).then(
      restartCode => {
        logRestartEvent('runRestart: restartTui resolved', { restartCode })
        if (restartCode !== 0) {
          writeHandoffNotice(
            `\ndsh-tui restart failed to spawn (exit ${restartCode}).${ended()}`,
          )
        } else {
          dropHeldInputs()
        }
        process.exit(restartCode)
      },
      restartError => {
        const message = restartError instanceof Error ? restartError.message : String(restartError)
        logRestartEvent('runRestart: restartTui rejected', { message })
        writeHandoffNotice(
          `\ndsh-tui restart failed: ${message}.${ended()}`,
        )
        process.exit(1)
      },
    )
  }, stalled)
}

function runUpdate(
  ctx: Context,
  profile: string | undefined,
  sessionId: string,
  plan: UpdatePlan,
  kernel: KernelBackendId,
  hint: (sessionId: string) => string = id => resumeCommand(profile, id),
  exitSeam?: ProcessExitSeam,
): void {
  const recovery = preservedSessionTail(sessionId, hint)
  disposeRootAndThen(ctx, () => {
    logRestartEvent('update: starting', {
      profile,
      tui: plan.tui.kind === 'update' ? `${plan.tui.current}->${plan.tui.latest}` : plan.tui.kind,
      host: plan.host.kind === 'install' ? `${plan.host.from ?? '?'}->${plan.host.to}` : plan.host.kind,
      launcher: plan.launcher.kind,
    })
    writeHandoffNotice(`\ndsh-tui: installation starts. Check/repair an interrupted installation before resuming.${recovery}`)
    if (profile === undefined) {
      writeHandoffNotice(`\n${t('update-aborted-no-profile')}${recovery}`)
      process.exit(1)
    }
    const cancellation = new AbortController()
    const supervision: TuiRestartOptions = superviseReplacement(exitSeam, {})
    const replacementRequest = exitSeam?.request
    if (exitSeam !== undefined) exitSeam.request = () => {
      cancellation.abort()
      // Installer owns its cancellation deadline. Entry fallback disposal
      // must not kill this process before the owned installer tree settles.
      return 'supervising'
    }
    const onSpawn = supervision.onSpawn
    supervision.onSpawn = child => {
      if (exitSeam !== undefined) exitSeam.request = replacementRequest
      onSpawn?.(child)
    }
    void updateTuiAndRestart(sessionId, profile, plan, kernel, supervision, cancellation.signal).then(
      ({ updateCode, restartCode }) => {
        logRestartEvent('update: finished', { updateCode, restartCode })
        if (updateCode !== 0) {
          writeHandoffNotice(
            `\ndsh-tui update failed (exit ${updateCode}). Check/repair the installation before resuming.${preservedSessionTail(sessionId, hint)}`,
          )
        }
        process.exit(restartCode)
      },
      updateError => {
        logRestartEvent('update: rejected')
        const message = updateError instanceof Error ? updateError.message : String(updateError)
        writeHandoffNotice(
          `\ndsh-tui update failed: ${message}. Check/repair the installation before resuming.${preservedSessionTail(sessionId, hint)}`,
        )
        process.exit(1)
      },
    )
  })
}

/** Deferred runtime failures must restore the terminal and fail the process. */
export function handleStartupError(ctx: Context, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error)
  void finishExit(ctx, undefined, lastBootedFullscreen ?? true, undefined,
    `dsh-tui startup failed: ${message}`, () => disposeRootAndExit(ctx, 1))
}

/**
 * Dispose the whole application before process exit, with a bounded fallback.
 * Mirrors the deleted dsh-tui front-door exit semantics.
 */
function disposeRootAndExit(ctx: Context, code: number): void {
  disposeRootAndThen(ctx, () => process.exit(code), code)
}

/**
 * The real way back into a session after the TUI process is gone. The
 * package ships no `dsh-tui` bin — resuming means feeding the session id
 * through `DSH_TUI_RESUME_SESSION` (what cordis.patch.yml's `sessionId`
 * reads) and
 * booting the same profile; on Windows the repo's dsh-tui.cmd wrapper
 * does this via --resume + ~/.dsh-tui/resume.txt.
 */
function resumeCommand(profile: string | undefined, sessionId: string): string {
  const boot = profile === undefined ? 'dsh --config cordis.yml' : `dsh --profile ${profile}`
  return process.platform === 'win32'
    ? `dsh-tui --resume ${sessionId}`
    : `DSH_TUI_RESUME_SESSION=${sessionId} ${boot}`
}

/**
 * Dispose the Cordis tree, then run a process-level handoff action. The
 * fallback exit keeps the caller's intended code when disposal stalls — the
 * handoff (update/restart) may legitimately take longer than the bound, and
 * reporting failure on a clean exit would mislead wrapper scripts.
 */
function disposeRootAndThen(ctx: Context, done: () => void, fallback: number | (() => void) = 1): void {
  const startedAt = Date.now()
  const timer = setTimeout(() => {
    // Diagnosis for a stalled disposal: without this line the fallback exit
    // is indistinguishable from a successful handoff in the field.
    logRestartEvent('dispose: timeout, taking fallback exit', typeof fallback === 'number' ? { fallbackCode: fallback } : { fallback: 'signal' })
    if (typeof fallback === 'number') process.exit(fallback)
    else fallback()
  }, 5000)
  timer.unref()
  // A composition still running into this root settles first.
  // The pooled, process-wide resources of every backend this process actually
  // loaded are closed here — after the fiber, never before (P0 D4-P2/P3).
  void disposeRootSettled(ctx, () => withHostRootCapability(() => rootContext(ctx).fiber.dispose())).finally(() => unloadBackends()).then(
    () => {
      clearTimeout(timer)
      // The teardown's length, to restart.log only (never the terminal).
      logRestartEvent('dispose: root disposed', { ms: Date.now() - startedAt })
      done()
    },
    () => {
      clearTimeout(timer)
      done()
    },
  )
}
