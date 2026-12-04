import type { Context } from '@deepseek-ai/cordis'
import { t } from '../i18n.js'
import type { ChannelUi } from '../adapter/ports/channel-ui.js'

interface Panel {
  subscribe(listener: () => void): () => void
  getSnapshot(): unknown
}

interface PendingRemoteEvents {
  getPendingRemoteEvents?(): readonly { event: string; agentId: string }[]
}

/** Observe a forwarded blocking ask without occupying its answerer seat. The
 * gateway snapshot has no stable request id; only bind asks seen on this row. */
export function observeQuestionWaits(
  ctx: Context,
  mount: { channel: Pick<ChannelUi, 'agentId' | 'agentBindingGeneration' | 'status' | 'notify' | 'subscribe'>; own(dispose: () => void): () => void },
  questions: Panel,
  approvals: Panel,
): void {
  const { channel } = mount
  const event = 'user-questions/request'
  const requests = new Map<() => void, boolean>()
  let generation = channel.agentBindingGeneration
  let dismiss: (() => void) | undefined
  let live = true

  // The answerer is authoritative even when a host extension's optional
  // read model or the view being unloaded throws.
  function optional<T>(operation: () => T): T | undefined {
    try { return operation() } catch { return undefined }
  }

  let scheduled = false
  function refresh(): void {
    if (scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      const waiting = live && [...requests.values()].includes(true) && optional(() => {
        if (channel.status === 'disposed' || generation !== channel.agentBindingGeneration
          || questions.getSnapshot() || approvals.getSnapshot()) return false
        const gateway: PendingRemoteEvents | undefined = ctx.get('typertGateway')
        return gateway?.getPendingRemoteEvents?.().some(row => row.event === event && row.agentId === channel.agentId)
      })
      if (waiting) {
        dismiss ??= optional(() => channel.notify(t('question-awaiting-answer'), { timeoutMs: 0 }))
      } else if (dismiss !== undefined) {
        const remove = dismiss
        dismiss = undefined
        optional(remove)
      }
    })
  }

  const releaseChannel = channel.subscribe(() => {
    if (generation === channel.agentBindingGeneration && channel.status !== 'disposed') return
    generation = channel.agentBindingGeneration
    for (const finish of [...requests.keys()]) finish()
  })
  const releaseQuestions = questions.subscribe(refresh)
  const releaseApprovals = approvals.subscribe(refresh)
  const releaseObserver = ctx.on(event, (request, next) => {
    const agent = request.agent
    const binding = optional(() => channel.agentBindingGeneration)
    const result = next()
    if (!live || agent === undefined || binding === undefined || request.signal?.aborted
      || !optional(() => agent.id === channel.agentId && binding === channel.agentBindingGeneration
        && ctx.get('agents')?.get(agent.id) === agent) || typeof result?.then !== 'function') return result

    // The promise may outlive this screen. Its bound callback keeps only the
    // cleared controller after either the row or the UI registration retires.
    const lifetime = new AbortController()
    const finish = lifetime.abort.bind(lifetime, undefined)
    const timer = setTimeout(() => {
      requests.set(finish, true)
      refresh()
    }, 150)
    requests.set(finish, false)
    lifetime.signal.addEventListener('abort', () => {
      requests.delete(finish)
      clearTimeout(timer)
      request.signal?.removeEventListener('abort', finish)
      refresh()
    }, { once: true })
    request.signal?.addEventListener('abort', finish, { once: true })
    void Promise.resolve(result).then(finish, finish)
    return result
  }, { prepend: true })
  const release = mount.own(() => {
    live = false
    releaseObserver()
    releaseChannel()
    releaseQuestions()
    releaseApprovals()
    for (const finish of [...requests.keys()]) finish()
    refresh()
  })
  ctx.effect(() => release)
}
