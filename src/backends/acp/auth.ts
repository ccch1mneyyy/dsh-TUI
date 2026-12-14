/** ACP agent-owned authentication. Terminal methods need a separate terminal. */
import { randomUUID } from 'node:crypto'
import type { BackendLocale } from '../../agent/backend.js'
import type { QuestionAnswers, SessionCapabilities } from '../../agent/capabilities.js'
import type { AgentEvent } from '../../agent/events.js'
import type { AcpAuthMethod } from './protocol.js'
import { AcpRpcError } from './rpc.js'
import { acpText } from './text.js'

export const isAcpAuthRequired = (error: unknown): boolean => error instanceof AcpRpcError && error.code === -32000

export function createAcpAuth(advertised: readonly AcpAuthMethod[] | undefined, context: {
  locale(): BackendLocale
  idle(): boolean
  authenticate(methodId: string): Promise<unknown>
  emit(events: readonly AgentEvent[]): void
}) {
  const methods = new Map<string, AcpAuthMethod>()
  if (Array.isArray(advertised)) {
    for (const value of advertised as readonly unknown[]) {
      if (value === null || typeof value !== 'object') continue
      const method = value as AcpAuthMethod
      if (typeof method.id !== 'string' || method.id === '' || typeof method.name !== 'string' || method.name === '' || methods.has(method.id)) continue
      methods.set(method.id, method)
    }
  }
  if (methods.size === 0) return undefined
  const supported = [...methods.values()].filter(method =>
    (method.type === undefined || method.type === 'agent')
      && !(method._meta !== null && typeof method._meta === 'object' && Object.hasOwn(method._meta, 'terminal-auth')))
  const external = [...methods.values()].filter(method => !supported.includes(method))
  let state: 'unknown' | 'required' | 'completed' = 'unknown'
  let disposed = false
  let loginPromise: Promise<void> | undefined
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
  const run = async (): Promise<void> => {
    if (disposed) return
    if (!context.idle()) throw new Error(text('auth-busy'))
    if (supported.length === 0) { notice('warning', externalText()); return }
    let selected = supported[0]!
    if (supported.length > 1) {
      const choices = new Map(supported.map((method, index) => [`${index + 1}. ${label(method)}`, method]))
      const answers = await new Promise<QuestionAnswers | undefined>(resolve => {
        const id = `acp-login:${randomUUID()}`
        pending = { id, resolve }
        context.emit([{ type: 'question.request', request: { requestId: id, questions: [{
          question: text('auth-choose'), purpose: 'auth', hideCustomInput: true,
          options: [...choices].map(([label, method]) => ({ label, ...(typeof method.description === 'string' ? { description: method.description } : {}) })),
        }] } }])
      })
      if (disposed) return
      const answer = answers?.answers.length === 1 ? answers.answers[0] : undefined
      const method = answer?.selected.length === 1 && (answer.custom === undefined || answer.custom === '')
        ? choices.get(answer.selected[0]!) : undefined
      if (method === undefined) { notice('info', text('auth-cancelled')); return }
      selected = method
    }
    if (disposed) return
    try {
      await context.authenticate(selected.id)
      if (disposed) return
      state = 'completed'
      notice('info', text('auth-completed'))
    } catch (error) {
      if (disposed) return
      state = isAcpAuthRequired(error) ? 'required' : 'unknown'
      throw new Error(text('auth-failed', { error: isAcpAuthRequired(error) ? text('auth-required') : error instanceof Error ? error.message : String(error) }))
    }
  }
  const capability: NonNullable<SessionCapabilities['auth']> = {
    status: () => Promise.resolve({ lines: [text(state === 'required' ? 'auth-required' : state === 'completed' ? 'auth-completed' : 'auth-unknown'), ...(external.length === 0 ? [] : [externalText()])] }),
    login() {
      if (disposed) return Promise.reject(new Error(text('auth-closed')))
      if (loginPromise !== undefined) return loginPromise
      if (!context.idle()) return Promise.reject(new Error(text('auth-busy')))
      // Claim the login before its first event/await, including a synchronous UI reply.
      loginPromise = Promise.resolve().then(run).finally(() => { loginPromise = undefined })
      return loginPromise
    },
    reconnect: () => Promise.reject(new Error(text('auth-reopen'))),
  }
  return {
    capability,
    ...(supported.length > 1 ? { questions: {
      respond: (id: string, answers: QuestionAnswers) => settle(id, answers),
      cancel: (id: string) => settle(id),
    } } : {}),
    get busy() { return loginPromise !== undefined },
    required() { if (!disposed) state = 'required' },
    dispose() {
      disposed = true
      if (pending !== undefined) settle(pending.id)
    },
  }
}
