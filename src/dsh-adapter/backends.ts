/** Profile installs, OAuth, entry signals and non-DSH startup session ownership. */
import type { Context } from '@deepseek-ai/cordis'
import type { AgentBackend, OAuthCredentialSource, OpenTarget, SdkInstallSurface, SdkInstallTarget, SdkInstaller } from '../agent/backend.js'
import type { AgentEvent } from '../agent/events.js'
import type { AgentSession } from '../agent/session.js'
import { formatSessionRef } from '../agent/refs.js'
import { getBackend } from '../runtime/backendRegistry.js'
import { createBackendHost, type BackendServices } from '../runtime/backends.js'
import { reserveMount, reserveNewSession } from '../sessionMounts.js'
import { resumeTargetFromArgv } from '../sessionHistory.js'
import { mountFailureText } from '../sessions/resumeFailure.js'
import { installedTuiVersion } from '../update.js'
import { installExecutor } from './install/executors.js'
import { suppressEntrySignal } from './process-exit.js'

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

/** Load the credential provider only for a selected backend or a picker probe. */
export async function backendServices(ctx: Context, cwd: string, stderr: (line: string) => void = () => undefined): Promise<BackendServices> {
  const { createOAuthCredentialSource } = await import('./oauth-credential-source.js')
  const appVersion = installedTuiVersion()
  return {
    cwd,
    ...(appVersion === undefined ? {} : { appVersion }),
    warn: message => ctx.logger.warn(message),
    stderr,
    suppressInterrupt: () => suppressEntrySignal('SIGINT'),
    oauthCredential: provider => {
      let source = credentialSources.get(provider)
      if (source === undefined) {
        source = createOAuthCredentialSource(provider)
        credentialSources.set(provider, source)
      }
      return source
    },
  }
}

/**
 * What the channel needs about the startup backend before its session exists,
 * plus `start()`, which opens it (mount claim, open, history); the screen
 * mounts in between.
 * A resume failure rejects `start()`; no fresh session is started instead.
 */
export async function prepareBackendStartup(ctx: Context, backend: AgentBackend, input: {
  readonly cwd: string
  readonly stderr: (line: string) => void
  readonly configuredSessionId?: string
  readonly argv: readonly string[]
}) {
  const launch = backend.launch
  if (launch === undefined) throw new Error(`dsh-tui: backend "${backend.id}" does not support startup`)
  const host = createBackendHost(backend.id, await backendServices(ctx, input.cwd, input.stderr))
  // An ACP agent's catalog appears only once detection has asked the agent.
  if (backend.catalog === undefined && typeof backend.detect === 'function') await backend.detect(host)
  const prefs = launch.sessionPrefs(host)
  const requested = (input.configuredSessionId ?? resumeTargetFromArgv(input.argv, () => prefs.lastSession()))?.trim()
  const resumeId = requested === undefined || requested === ''
    ? undefined
    : requested.startsWith(`${backend.id}:`) ? requested.slice(backend.id.length + 1) : requested
  const start = async (): Promise<{ session: AgentSession; initialHistory: readonly AgentEvent[] }> => {
    if (resumeId === undefined) {
      const session = await backend.open({ kind: 'create', cwd: input.cwd }, host)
      const { reservation } = await reserveNewSession(formatSessionRef(session.ref))
      reservation.settle()
      return { session, initialHistory: [] }
    }
    const key = formatSessionRef({ backendId: backend.id, sessionId: resumeId })
    const reserved = await reserveMount(key)
    if (!reserved.ok) {
      throw new Error(`dsh-tui: cannot resume ${backend.descriptor.label} session "${resumeId}": ${mountFailureText(reserved)} — ` +
        'two processes driving one session would interleave its transcript. Close that terminal, or drop --resume to start a fresh session.')
    }
    let session: AgentSession
    let initialHistory: readonly AgentEvent[]
    try {
      session = await backend.open({ kind: 'resume', sessionId: resumeId }, host)
      try {
        initialHistory = await session.history()
      } catch (error) {
        await session.dispose().catch(() => undefined)
        throw error
      }
    } catch (error) {
      reserved.reservation.abandon()
      const reason = error instanceof Error ? error.message : String(error)
      throw new Error(`dsh-tui: cannot resume ${backend.descriptor.label} session "${resumeId}": ${reason} — no fresh session was started instead. ` +
        'Drop --resume to start a fresh session.', { cause: error })
    }
    reserved.reservation.settle()
    prefs.setLastSession(resumeId)
    prefs.touch(resumeId)
    return { session, initialHistory }
  }
  return {
    // Boot and landing-page state use the target this backend actually opened.
    resumedSessionId: resumeId,
    label: backend.descriptor.label,
    backendId: backend.id,
    catalog: backend.catalog,
    sessionPrefs: prefs,
    start,
    // A submitted user row means the backend has persisted a resumable transcript.
    persisted: (_sessionId: string, rows: readonly { readonly kind: string }[]) => rows.some(row => row.kind === 'user'),
    resumeCommand: (sessionId: string) => launch.resumeCommand(sessionId),
    open: (target: Extract<OpenTarget, { readonly kind: 'create' | 'resume' }>) =>
      backend.open(target, target.kind === 'create' ? { ...host, cwd: target.cwd } : host),
  }
}

/** Resume failures abort boot; history is read before the channel's first paint. */
export async function openBackendStartup(ctx: Context, backend: AgentBackend, input: Parameters<typeof prepareBackendStartup>[2]) {
  const prepared = await prepareBackendStartup(ctx, backend, input)
  return { ...prepared, ...await prepared.start() }
}
