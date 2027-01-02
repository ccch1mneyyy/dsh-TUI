/** Backend startup and picker probes share the TUI's registry and host services. */
import type { BackendHost } from '../agent/backend.js'
import { fileChannelTokens } from '../backends/shared/channel-tokens.js'
import type { KernelStatus } from '../components/kernelCatalog.js'
import { getLang } from '../i18n.js'
import { logForDebugging } from '../utils/debug.js'
import { backendDataDir } from '../utils/paths.js'
import { runTerminalHandoff } from '../utils/terminalHandoff.js'
import { listOfferedBackends, loadBackend } from './backendRegistry.js'

export interface BackendServices extends Pick<BackendHost, 'cwd' | 'appVersion' | 'warn' | 'stderr' | 'oauthCredential'> {
  /** The entry's SIGINT handler must stand down while a child owns the terminal. */
  readonly suppressInterrupt?: () => () => void
}

/** Scope storage per backend and read the language live, including after /lang. */
export function createBackendHost(backendId: string, services: BackendServices): BackendHost {
  const { suppressInterrupt, ...shared } = services
  return {
    ...shared,
    dataDir: backendDataDir(backendId),
    locale: getLang,
    debug: logForDebugging,
    tokenStore: fileChannelTokens(undefined, logForDebugging),
    runTerminalCommand: async request => {
      const release = suppressInterrupt?.()
      try {
        return await runTerminalHandoff(request.cwd === undefined ? { ...request, cwd: shared.cwd } : request)
      } finally {
        release?.()
      }
    },
  }
}

/**
 * Probe every optional backend once (`dsh` is always available and has no
 * loader). Loading goes through the registry, so a probed backend's pool hook is
 * booked just like an opened one's — a backend that builds its pool in `detect()`
 * (the contract does not forbid it) is then still closed at exit. Failures leave
 * their row unavailable instead of failing the probe.
 */
export async function probeKernels(services: BackendServices): Promise<Record<string, KernelStatus>> {
  const statuses: Record<string, KernelStatus> = {}
  for (const entry of listOfferedBackends()) {
    if (entry.load === undefined) continue
    // One host per entry: `dataDir` is backend-scoped, and a probe must not
    // hand a backend a directory that is not its own.
    const host = createBackendHost(entry.id, services)
    try {
      statuses[entry.id] = await (await loadBackend(entry.id)).detect(host)
    } catch (error) {
      host.debug('dsh-tui: kernel probe failed (' + (error instanceof Error ? error.message : String(error)) + ')')
      statuses[entry.id] = { installed: false }
    }
  }
  return statuses
}
