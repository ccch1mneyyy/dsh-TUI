import { t } from '../i18n.js'
import { isVersionNewer, takeUpdateRestart } from '../update.js'

interface RestartHost {
  env: NodeJS.ProcessEnv
  tuiVersion(): string | undefined
  /** No engine runs on a hostless root. An active but unreadable one returns undefined. */
  engineVersion: (() => string | undefined) | undefined
  warn(message: string): void
  notice: ((message: string) => void) | undefined
}

/** Check the versions actually loaded by the replacement, before the first frame. */
export function reportUpdateRestart(host: RestartHost): void {
  const restart = takeUpdateRestart(host.env)
  if (restart === undefined) return
  const { tuiFrom, engineFrom, launcherAbsent, launcherVersion } = restart
  const { notice } = host
  // An engine-only update needs the profile version only for a known launcher.
  const profile = tuiFrom !== undefined || (notice !== undefined && launcherVersion !== undefined)
    ? host.tuiVersion() : undefined
  if (tuiFrom !== undefined && (profile === undefined || !isVersionNewer(profile, tuiFrom))) {
    const now = profile ?? 'unknown'
    host.warn(`dsh-tui: /update restarted but the version did not advance (still ${now}, was ${tuiFrom})`)
    notice?.(`dsh-tui: ${t('update-tui-not-advanced', { now, from: tuiFrom })}`)
  }
  if (engineFrom !== undefined && host.engineVersion !== undefined) {
    const engine = host.engineVersion()
    if (engine === undefined || !isVersionNewer(engine, engineFrom)) {
      const now = engine ?? 'unknown'
      host.warn(`dsh-tui: /update restarted but the dsh engine did not advance (still ${now}, was ${engineFrom})`)
      notice?.(t('update-engine-not-advanced', { now, from: engineFrom, command: 'dsh-tui update' }))
    }
  }
  if (notice === undefined) return
  if (launcherVersion === undefined) {
    // A direct dsh --profile launch has no shim to align, unlike a legacy shim.
    if (tuiFrom !== undefined && !launcherAbsent) {
      notice(`[dsh-tui] ${t('update-launcher-align-unknown', { version: profile ?? 'unknown' })}`)
    }
  } else if (profile !== undefined && isVersionNewer(profile, launcherVersion)) {
    notice(`[dsh-tui] ${t('update-launcher-outdated', { profile, launcher: launcherVersion })}`)
  }
}
