/** Host services, installation and detection for registered backends. */
import type { Context } from '@deepseek-ai/cordis'
import type { BackendHost, OAuthCredentialSource, SdkInstallSurface, SdkInstallTarget, SdkInstaller } from '../agent/backend.js'
import { getBackend, listOfferedBackends, loadBackend } from './backend-registry.js'
import type { KernelStatus } from '../components/kernelCatalog.js'
import { getLang } from '../i18n.js'
import { installedTuiVersion } from '../update.js'
import { logForDebugging } from '../utils/debug.js'
import { backendDataDir } from '../utils/paths.js'
import { runTerminalHandoff } from '../utils/terminalHandoff.js'
import { installExecutor } from './install/executors.js'
import { suppressEntrySignal } from './process-exit.js'
import { fileChannelTokens } from '../backends/shared/channel-tokens.js'

/**
 * The install surface of one registered backend (Stage B / B-1): the manifest's
 * recipe with the actions of the executor that recipe names. Undefined when the
 * entry declares no recipe, is not registered, or names an executor this host
 * does not implement — all three are "no install surface", which the picker
 * renders as the dim row's dead-end reason.
 *
 * The manifest says **what** (specifier + pin) and **which executor**; nothing
 * here imports a backend, and nothing is resolved before the user picks a row:
 * the entry behind that row is the one whose recipe gets run (§6 item 12).
 *
 * The id is a plain `string` on purpose, exactly like `getBackend`: membership is
 * half of what this answers, so asking about an id that was never registered is a
 * question with an answer, not a type error.
 */
export function installSurfaceFor(id: string): SdkInstallSurface | undefined {
  const recipe = getBackend(id)?.manifest.install
  if (recipe === undefined) return undefined
  const executor = installExecutor(recipe.executor)
  if (executor === undefined) return undefined
  return {
    ...recipe,
    resolveTarget: (): SdkInstallTarget => executor.resolveTarget(),
    start: (dir: string): SdkInstaller => executor.start(recipe.specifier, dir),
    preflight: (): Promise<boolean> => executor.preflight(),
  }
}

const credentialSources = new Map<string, OAuthCredentialSource>()

/**
 * The host services of one backend. Built per backend (not once for all of
 * them) because `dataDir` is backend-scoped: `<DATA_DIR>/backends/<id>` is the
 * only place a backend has any business writing, and the id is what names it.
 *
 * `locale` is a live read, not a snapshot: `/lang` switches the whole UI at
 * runtime, and a backend's own text follows it string by string (B-3). The
 * language union is restated by `getLang()`'s own return type, so a new
 * shipped language fails to compile here until the domain contract knows it.
 */
export async function createBackendHost(ctx: Context, backendId: string, cwd: string, stderr: (line: string) => void): Promise<BackendHost> {
  const { createOAuthCredentialSource } = await import('./oauth-credential-source.js')
  const appVersion = installedTuiVersion()
  return {
    cwd,
    dataDir: backendDataDir(backendId),
    locale: () => getLang(),
    ...(appVersion === undefined ? {} : { appVersion }),
    debug: message => logForDebugging(message),
    warn: message => ctx.logger.warn(message),
    stderr,
    tokenStore: fileChannelTokens(undefined, message => logForDebugging(message)),
    oauthCredential: provider => {
      let source = credentialSources.get(provider)
      if (source === undefined) {
        source = createOAuthCredentialSource(provider)
        credentialSources.set(provider, source)
      }
      return source
    },
    runTerminalCommand: async request => {
      const release = suppressEntrySignal('SIGINT')
      try {
        return await runTerminalHandoff(request.cwd === undefined ? { ...request, cwd } : request)
      } finally {
        release()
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
export async function probeKernels(ctx: Context, cwd: string): Promise<Record<string, KernelStatus>> {
  const statuses: Record<string, KernelStatus> = {}
  for (const entry of listOfferedBackends()) {
    if (entry.load === undefined) continue
    // One host per entry: `dataDir` is backend-scoped, and a probe must not
    // hand a backend a directory that is not its own.
    const host = await createBackendHost(ctx, entry.id, cwd, () => undefined)
    try {
      statuses[entry.id] = await (await loadBackend(entry.id)).detect(host)
    } catch (error) {
      host.debug('dsh-tui: kernel probe failed (' + (error instanceof Error ? error.message : String(error)) + ')')
      statuses[entry.id] = { installed: false }
    }
  }
  return statuses
}
