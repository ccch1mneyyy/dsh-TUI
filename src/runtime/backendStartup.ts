/** Open a registered backend using only its host contract and the TUI mount ledger. */
import type { AgentBackend, BackendHost, OpenTarget } from '../agent/backend.js'
import type { AgentEvent } from '../agent/events.js'
import type { AgentSession } from '../agent/session.js'
import { formatSessionRef } from '../agent/refs.js'
import { reserveMount, reserveNewSession } from '../sessionMounts.js'
import { resumeTargetFromArgv } from '../sessionHistory.js'
import { mountFailureText } from '../sessions/resumeFailure.js'
import type { createSessionStartup } from './sessionStartup.js'

/**
 * What the channel needs about the startup backend before its session exists,
 * plus `start()`, which opens it (mount claim, open, history).
 * A resume failure rejects `start()`; no fresh session is started instead.
 */
export async function prepareBackendStartup(host: BackendHost, backend: AgentBackend, input: {
  readonly configuredSessionId?: string
  readonly argv: readonly string[]
}) {
  const launch = backend.launch
  if (launch === undefined) throw new Error(`dsh-tui: backend "${backend.id}" does not support startup`)
  // An ACP agent's catalog appears only once detection has asked the agent.
  if (backend.catalog === undefined && typeof backend.detect === 'function') await backend.detect(host)
  const prefs = launch.sessionPrefs(host)
  const requested = (input.configuredSessionId ?? resumeTargetFromArgv(input.argv, () => prefs.lastSession()))?.trim()
  const resumeId = requested === undefined || requested === ''
    ? undefined
    : requested.startsWith(`${backend.id}:`) ? requested.slice(backend.id.length + 1) : requested
  const start = async (): Promise<{ session: AgentSession; initialHistory: readonly AgentEvent[] }> => {
    if (resumeId === undefined) {
      const session = await backend.open({ kind: 'create', cwd: host.cwd }, host)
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

/** The profile waits for history; an independent screen can mount immediately. */
export async function openBackendStartup(
  host: BackendHost,
  backend: AgentBackend,
  input: Parameters<typeof prepareBackendStartup>[2],
  pending?: ReturnType<typeof createSessionStartup>,
) {
  const prepared = await prepareBackendStartup(host, backend, input)
  if (pending === undefined) return { ...prepared, ...await prepared.start() }
  void prepared.start().then(
    ({ session, initialHistory }) => pending.resolve({ session, history: initialHistory }),
    pending.reject,
  )
  return { ...prepared, session: pending.session, initialHistory: [] }
}
