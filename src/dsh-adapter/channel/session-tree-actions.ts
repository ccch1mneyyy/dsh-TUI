import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { SessionId, type SessionEvent } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import type { AgentSession } from '../../agent/session.js'
import { t } from '../../i18n.js'
import { createDshSession, dshHandleOf } from '../backend/session.js'
import { appendInterruptedTurnEnd, createSeededAgent, liveSessionOffset, snapshotLiveSessionEvents, type SeededAgentRegistry } from '../compat/index.js'
import { readPersistedSession, type SessionReader } from '../compat/persistence.js'
import { closeLiveForkTurn } from '../compat/liveSession.js'
import { createFreshAgent, isUnstoredFreshSession } from '../fresh-agent.js'
import { type PresetComposition, composePreset, runningPresetOf } from '../presets.js'
import { holdsNoConversation, latestPolicyFacts, replayPolicyFacts } from '../session-seed.js'
import { attachForkToWorkspace } from '../workspace.js'
import { reserveNewSession } from '../../sessionMounts.js'
import { modelSeamOf } from './model-selection.js'
import { forkTarget, rewindTarget, turnUserText } from '../sessionTree.js'
import type { DshChannelBinding } from './binding.js'
import type { ChannelOwner } from './owner.js'
import type { ChannelState } from './types.js'

type Binding = DshChannelBinding
type TreeRewindState = Pick<ChannelState, 'working' | 'cwd' | 'provider' | 'model'>

async function waitForTurnEnd(session: unknown, fromSeq: number, timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const last = snapshotLiveSessionEvents(session).at(-1)
    if (last !== undefined && last.type === 'turn/end' && last.seq >= fromSeq) return true
    await new Promise(resolve => setTimeout(resolve, 200))
  }
  return false
}

/** Rewind or fork a selected tree node; loading foreign family logs stays in this persistence adapter seam. */
export function createTreeRewindAction(
  ctx: Context,
  state: TreeRewindState,
  deps: {
    owner: Pick<ChannelOwner, 'current'>
    binding: Pick<Binding, 'agent' | 'session' | 'capture' | 'isCurrent' | 'prepare' | 'abandon'>
    settleCompaction(): Promise<void>
    notify: ChannelState['notify']
    adoptForkedAgent(candidate: AgentSession, capture: ReturnType<Binding['capture']>, seed: readonly SessionEvent[], agentPreset: string | undefined, childId: SessionId): string
    notifySessionSwitched(kind: 'rewind' | 'fork', sessionId: string, previousSessionId: string): void
  },
) {
  return async (sessionId: string, seq: number, mode: 'rewind' | 'fork' = 'rewind'): Promise<string | null> => {
    const adoption = deps.binding.capture()
    const agents = ctx.get('agents') as SeededAgentRegistry | undefined
    if (!agents) {
      deps.notify(t('rewind-unavailable'), { color: 'error' })
      return null
    }
    await deps.settleCompaction()
    const entrySession = deps.binding.agent.session
    const currentId = String(entrySession.id)
    const childId = SessionId(randomUUID())
    let sourceEvents: readonly SessionEvent[]
    let sourceCwd = state.cwd
    let sourcePreset = runningPresetOf(entrySession)
    let forkFromLive = true
    if (sessionId === currentId) {
      sourceEvents = snapshotLiveSessionEvents(entrySession)
    } else {
      forkFromLive = false
      const persistence = ctx.get('sessionPersistence') as SessionReader | undefined
      if (!persistence || (typeof persistence.open !== 'function' && typeof persistence.load !== 'function')) {
        deps.notify(t('rewind-no-persistence'), { color: 'error' })
        return null
      }
      try {
        const loaded = await readPersistedSession(persistence, SessionId(sessionId))
        sourceEvents = loaded.events
        sourceCwd = loaded.meta.cwd ?? state.cwd
        sourcePreset = runningPresetOf({ header: loaded.meta, events: loaded.events }) ?? sourcePreset
      } catch (error) {
        deps.notify(t('rewind-load-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error' })
        return null
      }
    }
    const target = mode === 'fork' ? forkTarget(sourceEvents, seq) : rewindTarget(sourceEvents, seq)
    if (target.boundary < 0) {
      deps.notify(t('rewind-first-message'), { color: 'error' })
      return null
    }
    if (forkFromLive && !sourceEvents.some(event => event.seq > target.boundary && (
      event.type === 'user/message' || event.type === 'assistant/message' || event.type === 'tool/call' || event.type === 'tool/result'
    ))) {
      deps.notify(t('rewind-noop'), { color: 'warning' })
      return null
    }
    const restoredText = mode === 'fork' ? '' : turnUserText(sourceEvents, seq)
    let composed: PresetComposition
    try {
      composed = await composePreset(ctx, sourcePreset, 'recorded')
    } catch (error) {
      deps.notify(t('rewind-fork-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'error' })
      return null
    }
    if (!deps.owner.current() || deps.binding.agent.session !== entrySession) {
      deps.notify(t('rewind-session-changed'), { color: 'error' })
      return null
    }
    const wasWorking = state.working
    const cancelSeq = liveSessionOffset(deps.binding.agent.session)
    // Through the session: the queue it drops is this client's own discard,
    // not inputs the backend lost (those the channel would keep for the user).
    if (wasWorking) void deps.binding.session.cancel('switch')
    if (wasWorking && !await waitForTurnEnd(deps.binding.agent.session, cancelSeq, 30000)) {
      deps.notify(t('rewind-settling'), { color: 'error' })
      return null
    }
    const cut = sourceEvents.filter(event => event.seq <= target.boundary)
    const neverUsed = forkFromLive && isUnstoredFreshSession(entrySession)
    const seed = neverUsed || holdsNoConversation(cut) ? [] : cut
    // A policy-only cut starts fresh; seeded creation would publish it immediately.
    const cutHoldsNoConversation = seed.length === 0
    const policyFacts = cutHoldsNoConversation ? latestPolicyFacts(cut) : []
    const inheritedCount = seed.length
    const closeAfterCreate = target.closeTurn !== undefined && entrySession.header?.version >= 3
    if (target.closeTurn !== undefined && !closeAfterCreate) {
      appendInterruptedTurnEnd(seed, target.closeTurn)
    }
    // Announce the id before the factory: the child's log is created here, and
    // the publisher only learns the id from the registry on its next beat.
    const { reservation } = await reserveNewSession(String(childId))
    let candidate: AgentSession
    // A branch keeps the live explicit pin, not an adapter-default UI readout.
    const route = { ...(modelSeamOf(deps.binding.agent)?.current() ?? { provider: state.provider, model: state.model }) }
    try {
      const create = (): Promise<AgentHandle> => cutHoldsNoConversation
        ? createFreshAgent(ctx, agents, {
          sessionId: childId,
          meta: { cwd: sourceCwd, ...(composed.agentPreset === undefined ? {} : { agentPreset: composed.agentPreset }) },
          agentOptions: route,
          setup: composed.setup,
        })
        : createSeededAgent(ctx, agents, {
          sessionId: childId,
          seed,
          runtimeSession: entrySession,
          inheritedCount,
          cwd: sourceCwd,
          parentSession: SessionId(sessionId),
          agentPreset: composed.agentPreset,
          agentOptions: route,
          setup: async (agentCtx, agent) => {
            modelSeamOf(agent)?.select(route)
            if (closeAfterCreate) closeLiveForkTurn(agent.session, target.closeTurn!)
            if (mode === 'rewind') agent.inbox.clear()
            return composed.setup?.(agentCtx, agent)
          },
        })
      candidate = await deps.binding.prepare(adoption, async () => {
        const handle = await create()
        if (cutHoldsNoConversation) replayPolicyFacts(handle.agent.session, policyFacts)
        return createDshSession(ctx, handle)
      })
    } catch {
      reservation.abandon()
      deps.notify(t('rewind-create-failed'), { color: 'error' })
      return null
    }
    if (!deps.binding.isCurrent(adoption)) { await deps.binding.abandon(candidate); reservation.abandon(); return null }
    try {
      await attachForkToWorkspace(ctx, sourceCwd, dshHandleOf(candidate).agent.session)
    } catch (error) {
      deps.notify(t('rewind-attach-failed', { err: error instanceof Error ? error.message : String(error) }), { color: 'warning', timeoutMs: 8000 })
    }
    if (!deps.owner.current() || deps.binding.agent.session !== entrySession) {
      await deps.binding.abandon(candidate)
      reservation.abandon()
      deps.notify(t('rewind-session-changed'), { color: 'error' })
      return null
    }
    const replay = closeAfterCreate || mode === 'rewind' ? snapshotLiveSessionEvents(dshHandleOf(candidate).agent.session) : seed
    // `adoptForkedAgent` is the commit, and it THROWS when the adoption
    // transaction revokes the candidate.
    try {
      const sourceSessionId = deps.adoptForkedAgent(candidate, adoption, replay, composed.agentPreset, childId)
      reservation.settle()
      deps.notifySessionSwitched(mode === 'fork' ? 'fork' : 'rewind', String(childId), sourceSessionId)
      return restoredText
    } catch (error) {
      reservation.abandon()
      throw error
    }
  }
}
