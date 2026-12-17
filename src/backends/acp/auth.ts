/** ACP agent-owned and host-terminal authentication. */
import { randomUUID } from 'node:crypto'
import type { BackendLocale, TerminalCommandRequest } from '../../agent/backend.js'
import type { QuestionAnswers, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent, QuestionItemView } from '../../agent/events.js'
import type { AcpAuthMethod } from './protocol.js'
import { AcpRpcError, copyEnv } from './rpc.js'
import { acpText } from './text.js'

export const isAcpAuthRequired = (error: unknown): boolean => error instanceof AcpRpcError && error.code === -32000

export function acpAuthMethods(advertised: readonly AcpAuthMethod[] | undefined): readonly AcpAuthMethod[] {
  const methods = new Map<string, AcpAuthMethod>()
  if (Array.isArray(advertised)) {
    for (const value of advertised as readonly unknown[]) {
      if (value === null || typeof value !== 'object') continue
      const method = value as AcpAuthMethod
      if (typeof method.id !== 'string' || method.id === '' || typeof method.name !== 'string' || method.name === '' || methods.has(method.id)) continue
      methods.set(method.id, method)
    }
  }
  return [...methods.values()]
}

export const isTerminalAuthMethod = (method: AcpAuthMethod): boolean =>
  method.type === 'terminal'
  || (method._meta !== null && typeof method._meta === 'object' && Object.hasOwn(method._meta, 'terminal-auth'))

export const supportsAcpAuthenticate = (method: AcpAuthMethod): boolean =>
  (method.type === undefined || method.type === 'agent') && !isTerminalAuthMethod(method)

export interface TerminalAuthDefaults {
  readonly command: string
  readonly cwd: string
  readonly env?: Readonly<Record<string, string | undefined>>
}

const isPlainRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

function stringArray(value: unknown): readonly string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string') ? [...value] : []
}

/** Resolve an advertised terminal auth method (`_meta['terminal-auth']` or
 *  `type === 'terminal'`) into a `TerminalCommandRequest`. */
export function resolveTerminalAuthCommand(
  method: AcpAuthMethod,
  defaults: TerminalAuthDefaults,
): TerminalCommandRequest | undefined {
  if (method._meta !== null && typeof method._meta === 'object' && Object.hasOwn(method._meta, 'terminal-auth')) {
    const meta = isPlainRecord(method._meta['terminal-auth']) ? method._meta['terminal-auth'] : {}
    const command = typeof meta.command === 'string' && meta.command.trim() !== '' ? meta.command : defaults.command
    const args = stringArray(meta.args)
    const baseEnv = defaults.env !== undefined ? copyEnv(defaults.env) : undefined
    let env = baseEnv
    if (isPlainRecord(meta.env)) {
      env = { ...(baseEnv ?? {}) }
      for (const [key, value] of Object.entries(meta.env)) {
        if (typeof value === 'string' || value === undefined) env[key] = value
      }
    }
    return { command, args, cwd: defaults.cwd, ...(env === undefined ? {} : { env }) }
  }
  if (method.type === 'terminal') {
    const args = stringArray(method.args)
    const env = defaults.env !== undefined ? copyEnv(defaults.env) : undefined
    return { command: defaults.command, args, cwd: defaults.cwd, ...(env === undefined ? {} : { env }) }
  }
  return undefined
}

/** Built-in CLI sign-in fallback when a preset agent advertises no runnable
 *  auth method and the host supports `runTerminalCommand`. */
export function presetTerminalAuthFallback(
  agentKey: string,
  defaults: TerminalAuthDefaults,
  locale: BackendLocale,
): { readonly method: AcpAuthMethod; readonly request: TerminalCommandRequest } | undefined {
  let command: string
  let args: readonly string[]
  let display: string
  switch (agentKey) {
    case 'agy':
      command = defaults.command
      args = ['login']
      display = 'agy login'
      break
    case 'pi':
      command = 'pi'
      args = []
      display = 'pi'
      break
    case 'gemini':
    case 'qwen':
    case 'opencode':
      command = defaults.command
      args = []
      display = agentKey
      break
    default:
      return undefined
  }
  const env = defaults.env !== undefined ? copyEnv(defaults.env) : undefined
  const request: TerminalCommandRequest = {
    command,
    args,
    cwd: defaults.cwd,
    ...(env === undefined ? {} : { env }),
  }
  const method: AcpAuthMethod = {
    id: `terminal-fallback:${agentKey}`,
    name: acpText(locale, 'auth-terminal-fallback-name', { command: display }),
    type: 'terminal',
    args,
  }
  return { method, request }
}

export type AcpAuthAsk = (question: QuestionItemView) => {
  readonly answer: Promise<QuestionAnswers | undefined>
  /** Replace the waiting question's link without answering or cancelling it. */
  setLink(link: string): void
  withdraw(): void
}

export function createAcpAuth(advertised: readonly AcpAuthMethod[] | undefined, context: {
  locale(): BackendLocale
  idle(): boolean
  authenticate(methodId: string, ask: AcpAuthAsk, method: AcpAuthMethod): Promise<unknown>
  /** True when the host supports interactive terminal sign-in (`runTerminalCommand`). */
  terminalAuth?: boolean
  /** Built-in CLI fallback used only when `terminalAuth` is true and no advertised method is runnable. */
  fallbackMethod?: AcpAuthMethod
  /** The agent-specific flow can ask for credentials or offer cancellation. */
  interactive?: boolean
  logout?(): Promise<void>
  emit(events: readonly AgentEvent[]): void
}) {
  const methods = acpAuthMethods(advertised)
  const isRunnable = (method: AcpAuthMethod): boolean =>
    supportsAcpAuthenticate(method) || (context.terminalAuth === true && isTerminalAuthMethod(method))
  const advertisedSupported = methods.filter(isRunnable)
  const supported = advertisedSupported.length > 0
    ? advertisedSupported
    : context.terminalAuth === true && context.fallbackMethod !== undefined
      ? [context.fallbackMethod]
      : []
  const external = methods.filter(method => !advertisedSupported.includes(method))
  if (methods.length === 0 && supported.length === 0 && context.logout === undefined) return undefined
  let state: 'unknown' | 'required' | 'completed' = 'unknown'
  let disposed = false
  let loginPromise: Promise<boolean> | undefined
  let loginMethod: string | undefined
  let logoutPromise: Promise<void> | undefined
  let pending: { readonly id: string; readonly resolve: (answers: QuestionAnswers | undefined) => void } | undefined
  const text = (key: Parameters<typeof acpText>[1], params?: Parameters<typeof acpText>[2]) => acpText(context.locale(), key, params)
  const label = (method: AcpAuthMethod): string => `${method.name} [${method.id}]`
  const externalText = () => text('auth-external', { methods: external.map(label).join(', ') })
  const notice = (level: 'info' | 'warning', message: string): void => {
    if (!disposed) context.emit([{ type: 'notice', level, text: message }])
  }
  const settle = (id: string, answers?: QuestionAnswers): void => {
    if (pending?.id !== id) return
    const resolve = pending.resolve
    pending = undefined
    context.emit([{ type: 'question.settled', requestId: id }])
    resolve(answers)
  }
  const ask: AcpAuthAsk = question => {
    let id = `acp-login:${randomUUID()}`
    const answer = new Promise<QuestionAnswers | undefined>(resolve => {
      if (disposed) return resolve(undefined)
      pending = { id, resolve }
      context.emit([{ type: 'question.request', request: { requestId: id, questions: [question] } }])
    })
    return {
      answer,
      setLink(link) {
        if (pending?.id !== id || question.link === link) return
        const previousId = id
        id = `acp-login:${randomUUID()}`
        question = { ...question, link }
        // Retire the old id before listeners react to its withdrawal. The
        // replacement owns the same answer; stale UI replies cannot settle it.
        pending = { id, resolve: pending.resolve }
        context.emit([
          { type: 'question.settled', requestId: previousId },
          { type: 'question.request', request: { requestId: id, questions: [question] } },
        ])
      },
      withdraw: () => settle(id),
    }
  }
  const run = async (methodId?: string): Promise<boolean> => {
    // The session may be disposed before this microtask runs.
    if (disposed) return false
    let selected = methodId === undefined ? supported[0] : supported.find(method => method.id === methodId)
    if (methodId !== undefined && selected === undefined) throw new Error(text('auth-unavailable'))
    if (selected === undefined) { notice('warning', externalText()); return false }
    if (methodId === undefined && supported.length > 1) {
      const choices = new Map(supported.map((method, index) => [`${index + 1}. ${label(method)}`, method]))
      const answers = await ask({
        question: text('auth-choose'), purpose: 'auth', hideCustomInput: true,
        options: [...choices].map(([label, method]) => ({ label, ...(typeof method.description === 'string' ? { description: method.description } : {}) })),
      }).answer
      if (disposed) return false
      const picked = answers?.answers[0]?.selected
      const method = picked?.length === 1 ? choices.get(picked[0]!) : undefined
      if (method === undefined) { notice('info', text('auth-cancelled')); return false }
      selected = method
    }
    try {
      const completed = await context.authenticate(selected.id, ask, selected)
      if (disposed) return false
      if (completed === false) { notice('info', text('auth-stopped')); return false }
      state = 'completed'
      notice('info', text('auth-completed'))
      return true
    } catch (error) {
      if (disposed) return false
      state = isAcpAuthRequired(error) ? 'required' : 'unknown'
      throw new Error(text('auth-failed', { error: isAcpAuthRequired(error) ? text('auth-required') : error instanceof Error ? error.message : String(error) }))
    }
  }
  const login = (methodId?: string): Promise<boolean> => {
    if (disposed) return Promise.reject(new Error(text('auth-closed')))
    if (loginPromise !== undefined) return methodId === loginMethod ? loginPromise : Promise.reject(new Error(text('auth-busy')))
    if (!context.idle() || logoutPromise !== undefined) return Promise.reject(new Error(text('auth-busy')))
    // Claim before the first event/await, including a synchronous UI reply.
    loginMethod = methodId
    loginPromise = Promise.resolve().then(() => run(methodId)).finally(() => {
      loginPromise = undefined
      loginMethod = undefined
    })
    return loginPromise
  }
  const capability: NonNullable<SessionCapabilities['auth']> = {
    status: () => Promise.resolve({ lines: [text(state === 'required' ? 'auth-required' : state === 'completed' ? 'auth-completed' : 'auth-unknown'), ...(external.length === 0 ? [] : [externalText()])] }),
    ...(methods.length === 0 && supported.length === 0 ? {} : { login: () => login().then(() => undefined) }),
    ...(context.logout === undefined ? {} : { logout() {
      if (disposed) return Promise.reject(new Error(text('auth-closed')))
      if (logoutPromise !== undefined) return logoutPromise
      if (!context.idle() || loginPromise !== undefined) return Promise.reject(new Error(text('auth-busy')))
      logoutPromise = Promise.resolve().then(async () => {
        if (disposed) return
        await context.logout!()
        if (disposed) return
        state = 'required'
        notice('info', text('auth-logged-out'))
      }).finally(() => { logoutPromise = undefined })
      return logoutPromise
    } }),
    reconnect: () => Promise.reject(new Error(text('auth-reopen'))),
  }
  return {
    capability,
    login,
    ...(supported.length > 1 || context.interactive ? { questions: {
      respond: (id: string, answers: QuestionAnswers) => settle(id, answers),
      cancel: (id: string) => settle(id),
    } } : {}),
    get busy() { return loginPromise !== undefined || logoutPromise !== undefined },
    required() { state = 'required' },
    dispose() {
      disposed = true
      if (pending !== undefined) settle(pending.id)
    },
  }
}
