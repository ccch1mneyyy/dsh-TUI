/** Interactive update decisions belong to the mounted screen, not the installer. */
import type { ChannelUi } from '../adapter/ports/channel-ui.js'
import type { QuestionStoreLike } from '../channel/questions.js'
import { WORKING_GATE_NOTICES } from '../commands.js'
import { t } from '../i18n.js'
import {
  blockedUpdateMessages, confirmUpdateStorageMigration, describeHostStepReason, describeLauncherStepReason,
  idleReportMessages, installedTuiVersion, isBootDeadlockTarget, isStandaloneRuntime, updatePlanLayers,
  updatePlanState, updatePlanSuite, type EngineSkipMessages, type UpdatePlan, type checkForTuiUpdate, type resolveUpdatePlan,
} from '../update.js'

interface UpdateHost {
  profile: string | undefined
  channel: Pick<ChannelUi, 'working' | 'pushLocal'>
  notify: ChannelUi['notify']
  questionStore: QuestionStoreLike
  closed(): boolean
  resolvePlan: typeof resolveUpdatePlan
  checkVersion: typeof checkForTuiUpdate
  onReady(plan: UpdatePlan): void
}

export function createUpdatePreflight(host: UpdateHost) {
  const { channel, notify, profile } = host
  // Recomposition releases the channel without taking the user-exit path.
  const lifetime = new AbortController()
  const closed = (): boolean => lifetime.signal.aborted || host.closed()
  let checking = false
  let timer: ReturnType<typeof setTimeout> | undefined

  // Repair commands must survive truncation of the one-line composer toast.
  function showReport({ title, report, toast }: EngineSkipMessages): void {
    channel.pushLocal(title, report.split('\n').map(line => line.trimEnd()), { lineLimit: 2000 })
    notify(toast, { color: 'warning' })
  }

  async function requestUpdate(): Promise<void> {
    if (closed() || checking) return
    checking = true
    try {
      // Even a current TUI may need an engine or launcher step (#1844).
      const plan = await host.resolvePlan({ signal: lifetime.signal })
      if (closed()) return
      const state = updatePlanState(plan)
      if (state === 'blocked') return showReport(blockedUpdateMessages(plan))
      if (state === 'empty') {
        notify(t('update-plan-empty', { layers: updatePlanSuite(plan) }))
        return
      }
      if (state === 'idle') {
        const report = idleReportMessages(plan)
        if (report !== undefined) return showReport(report)
        notify(t('update-plan-idle', {
          current: plan.tui.kind === 'latest' ? plan.tui.current : installedTuiVersion() ?? 'unknown',
          reason: describeLauncherStepReason(plan.launcher) ?? describeHostStepReason(plan.host),
        }), { color: 'warning' })
        return
      }
      if (plan.tui.kind === 'unknown') {
        notify(t('update-check-failed'))
      } else if (plan.tui.kind === 'update') {
        const { latest, authoritative } = plan.tui
        // A stale mirror may still offer the 0.7.0–0.7.1 boot deadlock (#307).
        if (isBootDeadlockTarget(latest)) {
          notify(t('update-refused-deadlock', { latest, authoritative: authoritative ?? latest }), { color: 'warning' })
          return
        }
        if (authoritative !== undefined) notify(t('update-mirror-lag', { latest, authoritative }))
      }
      if (!await confirmUpdateStorageMigration(plan, host.questionStore) || closed()) return
      if (channel.working) {
        notify(t(WORKING_GATE_NOTICES.update), { color: 'warning' })
        return
      }
      if (isStandaloneRuntime()) {
        notify(t('update-standalone-starting'))
      } else {
        const layers = updatePlanLayers(plan)
        notify(layers.length === 0 ? t('update-starting') : t('update-plan-starting', { layers: layers.join(' · ') }))
      }
      host.onReady(plan)
    } finally {
      checking = false
    }
  }

  function schedule(): void {
    if (closed() || timer !== undefined) return
    timer = setTimeout(async () => {
      timer = undefined
      if (closed()) return
      // Shared with the launchpad: drop a late result, never cancel its lookup.
      const update = await host.checkVersion()
      if (update === undefined || closed()) return
      const key = update.isStandalone ? 'update-standalone-available' : 'update-available'
      const suffix = update.isStandalone && update.checksumUrl === undefined
        ? ` ${t('update-standalone-no-checksum')}`
        : ''
      notify(`${t(key, { current: update.current, latest: update.latest })}${suffix}`, { color: 'warning', timeoutMs: 12000 })
    }, 1500)
    timer.unref()
  }

  return {
    onUpdate: profile === undefined ? undefined : requestUpdate,
    showReport,
    checkAfterStartup(startup?: Promise<unknown>): void {
      if (startup === undefined) schedule()
      else void startup.then(schedule, schedule)
    },
    dispose(): void {
      lifetime.abort()
      if (timer !== undefined) clearTimeout(timer)
    },
  }
}
