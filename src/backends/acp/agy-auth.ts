/** Antigravity's documented ACP authentication, without a terminal fallback. */
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendHost } from '../../agent/backend.js'
import type { SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent } from '../../agent/events.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import { cleanAgentDiagnostic } from '../shared/diagnostics.js'
import { acpAuthMethods, createAcpAuth, isAcpAuthRequired, supportsAcpAuthenticate, type AcpAuthAsk } from './auth.js'
import { ACP_PROTOCOL_VERSION, type AcpInitializeResult } from './protocol.js'
import { AcpConnection, AcpRpcError, copyEnv, type AcpLaunch } from './rpc.js'
import { acpText } from './text.js'
import { createAcpEventEmitter } from './events.js'

const memory = new WeakMap<BackendHost, string>()

function effectiveGeminiKey(launch: AcpLaunch): string {
  const env = launch.env
  if (env !== undefined && env !== null) {
    const keys = Object.getOwnPropertyNames(env)
    const ownKey = keys.includes('GEMINI_API_KEY')
      ? 'GEMINI_API_KEY'
      : process.platform === 'win32'
        ? keys.find(key => key.toLowerCase() === 'gemini_api_key')
        : undefined
    if (ownKey !== undefined) {
      const value = env[ownKey]
      return typeof value === 'string' ? value : ''
    }
  }
  return process.env.GEMINI_API_KEY ?? ''
}

export function clearAgyAuthSelection(host: BackendHost): void {
  memory.delete(host)
  if (host.dataDir === undefined) return
  try {
    rmSync(join(host.dataDir, 'agy-auth.json'), { force: true })
  } catch { /* Missing or already removed preference is harmless. */ }
}

export interface AgyAuthMethodView {
  readonly id: string
  readonly name: string
  /** Display label for hosts; preserves the agent-advertised name. */
  readonly label: string
  readonly description: string
  readonly requiresKey: boolean
  /** True only when this client can actually deliver a login URL. */
  readonly providesLink: boolean
}

/** A pre-session login lifetime. Subscribe before calling login. No transcript
 * or synthetic session id is created; dispose also cancels pending questions. */
export interface AgyAuthentication {
  readonly methods: readonly AgyAuthMethodView[]
  readonly capabilities: Pick<SessionCapabilities, 'auth' | 'questions'>
  /** True = this request completed; false = cancelled. Account identity and
   * model entitlement are not implied. A failed request rejects. */
  login(methodId: string): Promise<boolean>
  subscribe(listener: (events: readonly AgentEvent[]) => void): () => void
  dispose(): Promise<void>
}

export function selectedAgyAuth(host: BackendHost, launch: AcpLaunch): string | undefined {
  // A host-selected key belongs to this launch, not a previous login choice.
  if (effectiveGeminiKey(launch) !== '') return 'gemini-api-key'
  let stored: string | undefined
  if (host.dataDir === undefined) {
    stored = memory.get(host)
  } else {
    try {
      const value: unknown = JSON.parse(readFileSync(join(host.dataDir, 'agy-auth.json'), 'utf8'))
      if (value !== null && typeof value === 'object' && 'methodId' in value && typeof value.methodId === 'string') stored = value.methodId
    } catch { /* Missing or unreadable preference leaves the agent's own default. */ }
  }
  // A pinned API-key method with no key in the environment is stale residue:
  // clean it up so opening falls back to OAuth instead of failing with agy-key-missing.
  if (stored === 'gemini-api-key') {
    clearAgyAuthSelection(host)
    return undefined
  }
  return stored
}

function selectMethod(host: BackendHost, methodId: string): void {
  if (methodId !== 'gemini-api-key') {
    clearAgyAuthSelection(host)
    return
  }
  if (host.dataDir === undefined) memory.set(host, methodId)
  else writeFileAtomic(host.dataDir, 'agy-auth.json', `${JSON.stringify({ methodId })}\n`)
}

/** Only the official environment variable is used. An explicit non-key
 * authentication request masks it in that candidate process. */
export function agyAuthLaunch(launch: AcpLaunch, host: BackendHost, methodId: string | undefined): AcpLaunch {
  const key = methodId === undefined || methodId === 'gemini-api-key'
    ? effectiveGeminiKey(launch) : ''
  if (methodId === 'gemini-api-key' && key === '') throw new Error(acpText(host.locale(), 'agy-key-missing'))
  return { ...launch, env: { ...copyEnv(launch.env), GEMINI_API_KEY: key } }
}

/** Never forward a supplied key through an agent's stderr error text. */
export function agyAuthStderr(launch: AcpLaunch, line: string): string {
  const key = effectiveGeminiKey(launch)
  const sanitized = cleanAgentDiagnostic(line, key ? { secrets: [key] } : {})
  return key ? sanitized.split(key).join('[redacted]') : sanitized
}

export function requireAgyAuthMethod(init: AcpInitializeResult, methodId: string): void {
  if (!acpAuthMethods(init.authMethods).some(method => method.id === methodId && supportsAcpAuthenticate(method))) {
    throw new Error('The agent did not advertise the requested authentication method')
  }
}

export function supportsAgyLogout(init: AcpInitializeResult): boolean {
  const value = init.agentCapabilities?.auth?.logout
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Capture the host's launch environment before asking about cancellation. The
 * callback starts a fresh process and respects cancellation before adopting it. */
export async function authenticateAgy(methodId: string, launch: AcpLaunch, host: BackendHost, ask: AcpAuthAsk,
  run: (launch: AcpLaunch, methodId: string, signal: AbortSignal, confirmed: () => () => void, offerLink: (link: string) => void) => Promise<void>,
): Promise<boolean> {
  const text = (key: Parameters<typeof acpText>[1]) => acpText(host.locale(), key)
  const authenticatedLaunch = agyAuthLaunch(launch, host, methodId)
  const waiting = ask({ question: text(methodId === 'oauth-personal' ? 'agy-google-wait' : 'agy-auth-wait'), purpose: 'auth', hideCustomInput: true, options: [{ label: text('agy-auth-cancel') }] })
  const controller = new AbortController()
  let finished = false
  void waiting.answer.then(() => { if (!finished) controller.abort() })
  try {
    // A synchronous question cancellation is observed before spawning.
    await Promise.resolve()
    if (controller.signal.aborted) return false
    await run(authenticatedLaunch, methodId, controller.signal, () => {
      controller.signal.throwIfAborted()
      selectMethod(host, methodId)
      // Once the agent's success is adopted, cancellation must not kill the
      // newly active process while the previous process is being reaped.
      finished = true
      // The owner retires old work before notifying synchronous UI listeners.
      return waiting.withdraw
    }, waiting.setLink)
    if (controller.signal.aborted) return false
    return true
  } catch (error) {
    if (controller.signal.aborted) return false
    // RPC messages can echo credentials; do not include their raw text.
    if (isAcpAuthRequired(error)) throw new AcpRpcError(-32000, text('agy-auth-failed'))
    throw new Error(text('agy-auth-failed'))
  } finally {
    finished = true
    waiting.withdraw()
  }
}

export async function logoutAgy(connection: AcpConnection, init: AcpInitializeResult, host: BackendHost): Promise<void> {
  if (!supportsAgyLogout(init)) throw new Error(acpText(host.locale(), 'agy-logout-unavailable'))
  try {
    await connection.request('logout', {})
    // Host-managed keys and launch environment remain owned by the host.
    selectMethod(host, 'none')
  } catch { throw new Error(acpText(host.locale(), 'agy-logout-failed')) }
}

/** Called by the exported entry after resolving the executable like open(). */
export async function openAgyAuthenticationProcess(launch: AcpLaunch, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  const listeners = new Set<(events: readonly AgentEvent[]) => void>()
  const connections = new Set<AcpConnection>()
  let closed = false
  let auth: ReturnType<typeof createAcpAuth>
  let current: AcpConnection
  const emit = createAcpEventEmitter(listeners)
  const spawn = (next: AcpLaunch): AcpConnection => {
    const agent = new AcpConnection(next, {
      notification() {},
      request: method => Promise.reject(new AcpRpcError(-32601, `${method} is not supported by this client`)),
      stderr: line => { const safe = agyAuthStderr(next, line); if (host.stderr) host.stderr(safe); else host.debug(`acp:agy: ${safe}`) },
      exit() { if (current === agent) { closed = true; auth?.dispose() } },
    })
    connections.add(agent)
    return agent
  }
  const close = async (agent: AcpConnection): Promise<void> => { await agent.close(); connections.delete(agent) }
  const initialize = async (agent: AcpConnection): Promise<AcpInitializeResult> => {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const request = agent.request<AcpInitializeResult>('initialize', {
        protocolVersion: ACP_PROTOCOL_VERSION,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'dsh-agent-backends', version: host.appVersion ?? '0' },
      })
      const result = await Promise.race([request, new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('ACP initialize timed out')), 60_000)
      })])
      if (result?.protocolVersion !== ACP_PROTOCOL_VERSION) throw new Error('Unsupported ACP protocol version')
      return result
    } finally { clearTimeout(timer) }
  }
  signal?.throwIfAborted()
  // Discovery does not require a host key or start key authentication.
  current = spawn({ ...launch, env: { ...copyEnv(launch.env), GEMINI_API_KEY: '' } })
  const abort = (): void => { void current.close().catch(() => host.warn(acpText(host.locale(), 'agy-auth-failed'))) }
  signal?.addEventListener('abort', abort, { once: true })
  let init: AcpInitializeResult
  try {
    init = await initialize(current)
    signal?.throwIfAborted()
    if (closed) throw new Error(acpText(host.locale(), 'auth-closed'))
  } catch (error) {
    await close(current)
    throw error
  } finally { signal?.removeEventListener('abort', abort) }
  const methods = acpAuthMethods(init.authMethods).map(method => ({
    id: method.id, name: method.name, label: method.name, description: typeof method.description === 'string' ? method.description : '',
    requiresKey: method.id === 'gemini-api-key', providesLink: false,
  }))
  auth = createAcpAuth(init.authMethods, {
    locale: () => host.locale(), idle: () => !closed, interactive: true, emit,
    authenticate: (methodId, ask) => authenticateAgy(methodId, launch, host, ask, async (next, id, signal, confirmed) => {
      const agent = spawn(next)
      const cancel = (): void => { void agent.close().catch(() => host.warn(acpText(host.locale(), 'agy-auth-failed'))) }
      signal.addEventListener('abort', cancel, { once: true })
      try {
        const candidate = await initialize(agent)
        signal.throwIfAborted()
        await agent.request('authenticate', { methodId: id })
        if (closed) throw new Error('Authentication handle was closed')
        const releaseQuestion = confirmed()
        const previous = current
        current = agent
        init = candidate
        releaseQuestion()
        await close(previous).catch(() => host.warn(acpText(host.locale(), 'agy-close-failed')))
      } finally {
        signal.removeEventListener('abort', cancel)
        if (current !== agent) await close(agent)
      }
    }),
    ...(supportsAgyLogout(init) ? { logout: () => logoutAgy(current, init, host) } : {}),
  })
  return {
    methods,
    capabilities: auth === undefined ? {} : { auth: auth.capability, questions: auth.questions },
    login: methodId => auth?.login(methodId) ?? Promise.reject(new Error(acpText(host.locale(), 'auth-unavailable'))),
    subscribe(listener) {
      if (closed) return () => undefined
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async dispose() {
      closed = true
      auth?.dispose()
      await Promise.all([...connections].map(close))
      listeners.clear()
    },
  }
}
