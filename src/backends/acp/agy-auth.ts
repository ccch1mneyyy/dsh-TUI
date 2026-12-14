/** Antigravity's documented ACP authentication, without a terminal fallback. */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { BackendHost } from '../../agent/backend.js'
import type { SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent } from '../../agent/events.js'
import { writeFileAtomic } from '../shared/atomic-file.js'
import { acpAuthMethods, createAcpAuth, isAcpAuthRequired, supportsAcpAuthenticate, type AcpAuthAsk } from './auth.js'
import { ACP_PROTOCOL_VERSION, type AcpInitializeResult } from './protocol.js'
import { AcpConnection, AcpRpcError, type AcpLaunch } from './rpc.js'
import { acpText } from './text.js'

/** Owned by the host's credential store; auth preferences contain no key. */
const KEY_REF = 'CHANNEL_AGY_GEMINI_API_KEY_TOKEN'
const memory = new WeakMap<BackendHost, string>()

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

export function selectedAgyAuth(host: BackendHost): string | undefined {
  if (host.dataDir === undefined) return memory.get(host)
  try {
    const value: unknown = JSON.parse(readFileSync(join(host.dataDir, 'agy-auth.json'), 'utf8'))
    if (value !== null && typeof value === 'object' && 'methodId' in value && typeof value.methodId === 'string') return value.methodId
  } catch { /* Missing or unreadable preference leaves the agent's own default. */ }
  return undefined
}

function selectMethod(host: BackendHost, methodId: string): void {
  if (host.dataDir === undefined) memory.set(host, methodId)
  else writeFileAtomic(host.dataDir, 'agy-auth.json', `${JSON.stringify({ methodId })}\n`)
}

/** Only the official environment variable is set. `_meta` credential fields
 * are undocumented. An explicit non-key choice masks any inherited API key. */
export function agyAuthLaunch(launch: AcpLaunch, host: BackendHost, methodId: string | undefined): AcpLaunch {
  if (methodId === undefined) return { ...launch, env: { ...launch.env, GEMINI_API_KEY: launch.env?.GEMINI_API_KEY ?? process.env.GEMINI_API_KEY ?? '' } }
  let key = ''
  if (methodId === 'gemini-api-key') {
    key = host.tokenStore?.read(KEY_REF) ?? ''
    if (key === '') throw new Error(acpText(host.locale(), 'agy-key-missing'))
  }
  return { ...launch, env: { ...launch.env, GEMINI_API_KEY: key } }
}

/** Never forward a supplied key through an agent's stderr error text. */
export function agyAuthStderr(launch: AcpLaunch, line: string): string {
  const key = launch.env?.GEMINI_API_KEY
  return key ? line.split(key).join('[redacted]') : line
}

/** The agent's observed output format must define the URL source before use. */
export function agyAuthLink(_output: unknown): string | undefined {
  return undefined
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

/** Ask/save and authenticate are separate outcomes. The callback must start a
 * fresh process with this launch, and respect cancellation before adopting it. */
export async function authenticateAgy(methodId: string, launch: AcpLaunch, host: BackendHost, ask: AcpAuthAsk,
  emit: (events: readonly AgentEvent[]) => void,
  run: (launch: AcpLaunch, methodId: string, signal: AbortSignal, confirmed: () => () => void, offerLink: (link: string) => void) => Promise<void>,
): Promise<boolean> {
  const text = (key: Parameters<typeof acpText>[1]) => acpText(host.locale(), key)
  let authenticatedLaunch: AcpLaunch
  if (methodId === 'gemini-api-key') {
    const answer = await ask({ question: text('agy-key-ask'), purpose: 'auth', secret: true, options: [] }).answer
    const key = answer?.answers[0]?.custom?.trim()
    if (!key) return false
    try {
      if (host.tokenStore === undefined) throw new Error('No credential store')
      host.tokenStore.write(KEY_REF, key)
      if (host.tokenStore.read(KEY_REF) !== key) throw new Error('Credential was not saved')
    } catch { throw new Error(text('agy-key-save-failed')) }
    // Capture before an event/await gives another settings page a chance to
    // edit the shared store. This login belongs to the key it just accepted.
    authenticatedLaunch = { ...launch, env: { ...launch.env, GEMINI_API_KEY: key } }
    emit([{ type: 'notice', level: 'info', text: text('agy-key-saved') }])
  } else authenticatedLaunch = agyAuthLaunch(launch, host, methodId)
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
    // Stop this client's future key injection, even if a store erase fails.
    selectMethod(host, 'none')
    host.tokenStore?.erase(KEY_REF)
    if (host.tokenStore?.read(KEY_REF)) throw new Error('Credential was not removed')
  } catch { throw new Error(acpText(host.locale(), 'agy-logout-failed')) }
}

/** Called by the exported entry after resolving the executable like open(). */
export async function openAgyAuthenticationProcess(launch: AcpLaunch, host: BackendHost, signal?: AbortSignal): Promise<AgyAuthentication> {
  const listeners = new Set<(events: readonly AgentEvent[]) => void>()
  const connections = new Set<AcpConnection>()
  let closed = false
  let auth: ReturnType<typeof createAcpAuth>
  let current: AcpConnection
  const emit = (events: readonly AgentEvent[]): void => { for (const listener of listeners) listener(events) }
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
  // Discovery must remain reachable when a saved key was removed or invalid.
  current = spawn({ ...launch, env: { ...launch.env, GEMINI_API_KEY: '' } })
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
    authenticate: (methodId, ask) => authenticateAgy(methodId, launch, host, ask, emit, async (next, id, signal, confirmed) => {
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
