/** The exit funnel commits to exactly one replacement before releasing the UI. */
import { CHANNEL_UI_LIFETIME_ENDED } from '../adapter/channel/ui.js'
import type { ChannelUi } from '../adapter/ports/channel-ui.js'
import { formatHandoffNotice, handoffEventTag } from '../handoffEvents.js'
import { collectHeldInputs, heldInputsResumeCommand, takeHeldInputs, writeHeldInputs } from '../heldInputs.js'
import { t } from '../i18n.js'
import { addProcessErrorAbsorber } from '../ink/update-overflow-guard.js'
import type { KernelBackendId } from '../kernelPrefs.js'
import { beginRestartAttempt, isStandaloneRuntime, logRestartEvent, writeHandoffNotice, type restartTui, type updateTuiAndRestart, type TuiRestartOptions, type UpdatePlan } from '../update.js'

export type HandoffRequest =
  | { kind: 'restart' }
  | { kind: 'switch'; backend: KernelBackendId; name: string }
  | { kind: 'update'; plan: UpdatePlan; profile: string | undefined }

interface HandoffHost {
  channel: Pick<ChannelUi, 'agentId' | 'working' | 'pending' | 'stagedImage'>
  kernel: KernelBackendId
  fullscreen: boolean
  persist(reason: HandoffRequest['kind']): string
  hint(sessionId: string): string
  finishExit(notice: string | undefined, stderr: string | undefined, done: () => void, flags?: { keepAltScreen?: boolean }): Promise<void>
  dispose(done: () => void, stalled?: () => void): void
  supervise(cancelInstall?: () => void): Pick<TuiRestartOptions, 'onSpawn' | 'onTerminationSignal'>
  restartTui: typeof restartTui
  updateTuiAndRestart: typeof updateTuiAndRestart
}

export function runProcessHandoff(request: HandoffRequest, host: HandoffHost): void {
  const { channel, kernel, fullscreen } = host
  if (request.kind === 'restart') {
    beginRestartAttempt(channel.agentId)
    logRestartEvent('funnel: /restart branch entered')
  }
  const sessionId = host.persist(request.kind)
  if (request.kind === 'update') {
    const notice = isStandaloneRuntime() ? t('update-standalone-starting') : t('update-starting')
    void host.finishExit(notice, undefined, () => runUpdate(host, sessionId, request.plan, request.profile))
    return
  }

  if (request.kind === 'switch') {
    const { backend, name } = request
    logRestartEvent('funnel: backend-switch branch entered', { backend })
    logRestartEvent(handoffEventTag('starting'), { backend })
    // Only a fullscreen kernel switch keeps the alternate screen open for
    // the replacement's first-frame ACK. It never reopens the old session.
    void host.finishExit(
      formatHandoffNotice('starting', { name, color: process.stdout.isTTY === true }),
      undefined,
      () => runRestart(host, '', {
        backend, backendName: name,
        ...(fullscreen ? { handoffScreen: 'alt' } : {}),
      }),
      { keepAltScreen: fullscreen },
    )
    return
  }

  // Start reading staged images while their store is live. Both terminal
  // cleanup and collection must finish before disposal can release it.
  const held = collectHeldInputs(channel.pending, stageId => channel.stagedImage(stageId))
  void host.finishExit(t(channel.working ? 'restart-during-turn' : 'restart-starting'), undefined, () => {
    const restart = (env?: Record<string, string>): void => {
      runRestart(host, sessionId, { kernel, ...(env === undefined ? {} : { env }) })
    }
    // Only collection failure may drop the queue. A catch after restart
    // would risk disposing twice and spawning two replacements.
    void held.then(inputs => restart(writeHeldInputs(inputs)), () => restart())
  })
}

/**
 * The tail of a failed restart / update notice: how to resume the session —
 * or nothing, when there is none to resume (a backend session the CLI never
 * persisted hands over an empty id: a hint without an id would mislead).
 */
function preservedSessionTail(sessionId: string, hint: (sessionId: string) => string): string {
  return sessionId === '' ? '\n\n' : ` Your session is preserved — resume with:\n${hint(sessionId)}\n\n`
}

function runRestart(host: HandoffHost, sessionId: string, options: TuiRestartOptions): void {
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
  const resumeLine = (id: string): string => heldInputsResumeCommand(host.hint(id), options.env)
  const ended = (): string => {
    if (sessionId === '') dropHeldInputs()
    return preservedSessionTail(sessionId, resumeLine)
  }
  const stalled = (): void => {
    writeHandoffNotice(`\ndsh-tui restart timed out while stopping the current turn.${ended()}`)
    process.exit(1)
  }
  host.dispose(() => {
    logRestartEvent('runRestart: root disposed, starting restartTui')
    const supervision = host.supervise()
    // The React tree stays mounted while supervising, so a late UI read of the
    // ended channel is logged instead of crashing the supervisor.
    addProcessErrorAbsorber(error => {
      if (!(error instanceof Error) || error.message !== CHANNEL_UI_LIFETIME_ENDED) return false
      logRestartEvent('supervisor: late UI read after dispose ignored', { at: error.stack?.split('\n').slice(1, 4).map(line => line.trim()).join(' | ') })
      return true
    })
    void host.restartTui(sessionId, { ...options, ...supervision }).then(
      restartCode => {
        logRestartEvent('runRestart: restartTui resolved', { restartCode })
        // A switch already reported the specific boot failure or crash.
        if (restartCode !== 0 && options.backend === undefined) {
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

function runUpdate(host: HandoffHost, sessionId: string, plan: UpdatePlan, profile: string | undefined): void {
  const recovery = preservedSessionTail(sessionId, host.hint)
  host.dispose(() => {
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
    const supervision = host.supervise(() => cancellation.abort())
    void host.updateTuiAndRestart(sessionId, profile, plan, host.kernel, supervision, cancellation.signal).then(
      ({ updateCode, restartCode }) => {
        logRestartEvent('update: finished', { updateCode, restartCode })
        if (updateCode !== 0) {
          writeHandoffNotice(
            `\ndsh-tui update failed (exit ${updateCode}). Check/repair the installation before resuming.${recovery}`,
          )
        }
        process.exit(restartCode)
      },
      updateError => {
        logRestartEvent('update: rejected')
        const message = updateError instanceof Error ? updateError.message : String(updateError)
        writeHandoffNotice(
          `\ndsh-tui update failed: ${message}. Check/repair the installation before resuming.${recovery}`,
        )
        process.exit(1)
      },
    )
  })
}
