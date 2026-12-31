/** Launcher metadata only. Each backend still owns its session history. */
import type { ChannelUi } from '../adapter/ports/channel-ui.js'
import type { KernelBackendId } from '../kernelPrefs.js'
import { logRestartEvent, writeLastRunRecord } from '../updateMeta.js'

export interface SessionMarkers {
  readonly backendId: KernelBackendId
  /** An explicit restart can reopen a stored session that has no user turns. */
  inspect(sessionId: string): { resumable: boolean; handoff: boolean }
  write(sessionId: string): void
  clear?(): void
}

export function backendSessionMarkers(
  backendId: KernelBackendId,
  channel: { readonly rows: readonly { readonly kind: string }[] },
  backend: {
    persisted(id: string, rows: readonly { readonly kind: string }[]): boolean
    readonly sessionPrefs: { setLastSession(id: string): void }
  },
): SessionMarkers {
  return {
    backendId,
    inspect(id) {
      const persisted = backend.persisted(id, channel.rows)
      return { resumable: persisted, handoff: persisted }
    },
    // Empty sessions leave the backend's previous preference intact.
    write: id => backend.sessionPrefs.setLastSession(id),
  }
}

export function mountSessionPersistence(
  channel: Pick<ChannelUi, 'ready' | 'subscribe' | 'agentId' | 'cwd'>,
  markers: SessionMarkers | undefined,
) {
  // Observational mounts do not own the user's records.
  if (markers === undefined) return { exit: () => '' }
  const attemptId = `${process.pid.toString(36)}-${Date.now().toString(36)}`
  const refresh = () => {
    const id = channel.ready ? channel.agentId : ''
    const live = id === '' ? undefined : markers.inspect(id)
    const sessionId = live?.resumable ? id : ''
    writeLastRunRecord({ backendId: markers.backendId, sessionId, cwd: channel.cwd, attemptId, pid: process.pid })
    return { sessionId, handoffId: live?.handoff ? id : '' }
  }

  refresh()
  // Resolving the open promise precedes binding the session and replaying
  // history. Wait for the channel, including /new after a failed open.
  let stop: (() => void) | undefined
  if (!channel.ready) {
    stop = channel.subscribe(() => {
      if (!channel.ready) return
      stop?.()
      stop = undefined
      refresh()
    })
  }

  return {
    exit(reason: 'quit' | 'crash' | 'restart' | 'update' | 'switch'): string {
      stop?.()
      // Only the replacement may stamp the new kernel's record.
      if (reason === 'switch') return ''
      const { sessionId, handoffId } = refresh()
      const target = reason === 'restart' || reason === 'update' ? handoffId : sessionId
      try {
        if (target !== '') markers.write(target)
        else if (reason !== 'crash') markers.clear?.()
        if (reason === 'restart') logRestartEvent('funnel: resume target updated')
      } catch (error) {
        // Marker I/O cannot block terminal restoration or the replacement.
        logRestartEvent('funnel: resume target write failed', {
          message: error instanceof Error ? error.message : String(error),
        })
      }
      return target
    },
  }
}
