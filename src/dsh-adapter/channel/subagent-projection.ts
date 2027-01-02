import { randomUUID } from 'node:crypto'
import type { Agent, AssistantStreamFrame } from '@deepseek-ai/dsh-agent'
import { markChannelReadDirty } from '../../adapter/channel/read-view.js'
import { agentMessageFailureOf, agentMessageTextOf, agentRelaySourceOf, foldAgentMessage } from '../../agent/messages.js'
import { SubagentActivityStore, type SubagentState } from '../subagents.js'
import type { SubagentTranscriptPage, SubagentTranscriptWindow } from '../../agent/capabilities.js'
import type { AgentIdentity, AgentMessageControl, AgentMessageSubmitInput, AgentMessageSubmitResult, AgentMessageView, SubagentTokenTotals, SubagentTokenUsage } from '../../adapter/ports/channel-view.js'
import type { ChannelState, ChatRow, SubagentControl, SubagentRow, SubagentTokenRequestScope } from './types.js'
import { isSubagentToolName } from './projection-helpers.js'
import { teamMailboxAsRelay } from '../compat/agent-team-0.2.0.js'
import { teamMessageOf } from '../team-tools.js'

/** A relay's body as the agent-message feed shows it: a team message without
 *  its `Team message from <name>:` framing block (the sender is `from`). */
function relayTextOf(source: unknown, content: unknown): string {
  const team = Array.isArray(content) ? teamMessageOf(source, content as readonly { readonly type: string }[]) : undefined
  return team?.text ?? agentMessageTextOf(content)
}

/**
 * Bound the retained description text. Evicting an older term does not cancel
 * its pending spawn: a separate count keeps those unmatched starts from
 * consuming a later delegation's title without retaining unbounded text.
 */
const MAX_PENDING_TASK_DESCRIPTIONS = 32

/** The projection key the host token meter publishes (its client-visible
 *  whole value is the four cumulative buckets). */
export const TOKEN_USAGE_PROJECTION_KEY = 'tokenUsage'

/** Name of the error the child-history readers raise when the channel
 *  binding changes mid-read. The view-triggered backfill treats it as a
 *  retryable cancellation, not a permanent miss. */
export const STALE_CHILD_READ_ERROR = 'dsh-tui:stale-child-read'

/** A cumulative token count on the wire: non-negative safe integer, else this
 *  bucket is unknown. A malformed bucket is never read as 0 here; how an
 *  incomplete value is treated belongs to the mapping below. */
const tokenCountOf = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined

/**
 * Map the host `tokenUsage` wire value to this app's display totals.
 *
 * Structural copy of `@deepseek-ai/dsh-token-meter`'s `TokenUsageProjection`
 * (four disjoint buckets, reasoning already inside `outputTokens`): the value
 * is host data, so it is read and displayed, never folded here. `total` is the
 * sum of the four. A value carrying no known bucket — absent, malformed, or a
 * future shape — is `undefined` (the views render `—`, not 0). Once at least
 * one bucket is known, the missing ones read as 0: the host wire always
 * carries all four, so an incomplete value is malformed as a whole rather
 * than partially readable.
 * @param value - Raw projection value.
 * @returns the display totals, or `undefined` when nothing usable is present.
 */
export function subagentTokenTotalsOf(value: unknown): SubagentTokenTotals | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  const input = tokenCountOf(record.uncachedInputTokens)
  const output = tokenCountOf(record.outputTokens)
  const cacheRead = tokenCountOf(record.cacheReadTokens)
  const cacheWrite = tokenCountOf(record.cacheWriteTokens)
  if (input === undefined && output === undefined && cacheRead === undefined && cacheWrite === undefined) return undefined
  const buckets = { input: input ?? 0, output: output ?? 0, cacheRead: cacheRead ?? 0, cacheWrite: cacheWrite ?? 0 }
  return { ...buckets, total: buckets.input + buckets.output + buckets.cacheRead + buckets.cacheWrite }
}

type ProjectionState = Pick<ChannelState, 'rows' | 'subagents' | 'subagentCost' | 'emit' | 'emitStream'>

/**
 * Structural view of the host `ctx.subagents` continuation service
 * (@deepseek-ai/dsh-subagent's SubagentRuntime) as this projection uses it.
 * Reached by an optional service lookup, so every member is optional and
 * the capability is the method's presence. Nothing here bypasses the
 * continuation manager: `prompt` goes through its exact-parent authority,
 * cold resume and inbox admission, `interrupt` through its authority check.
 */
export interface SubagentsServiceView {
  /** Exact live runtime owner; historical ancestry alone is not authority. */
  rootOf?(agent: Agent): Agent
  interrupt?(target: string, reason: unknown): void
  /** Browser-authored prompt to a direct continuable child: resolves with
   *  the accepted message's inbox id. The rc.2 host removed parentSessionId
   *  and mode from this request (the child's tree root is resolved from the
   *  Session); the extra fields are ignored there and still required by an
   *  older host, so they stay.
   */
  prompt?(request: {
    readonly requestId: string
    readonly parentSessionId: string
    readonly childSessionId: string
    readonly mode: 'continuable'
    readonly delivery: 'queue' | 'steer'
    readonly content: readonly { readonly type: 'text'; readonly text: string }[]
  }, signal: AbortSignal): Promise<{ readonly messageId: string }>
  /** Durable direct-child catalog read; no Agent is loaded, so the rows
   *  carry no liveness guarantee. Removed in 0.2.2-rc.2 (use
   *  `listDescendants`); kept for older hosts. */
  listChildren?(parentSessionId: string, signal?: AbortSignal): Promise<readonly SubagentCatalogEntryView[]>
  /** Recursive durable catalog walk, pre-order; the 0.2.2-rc.2 replacement
   *  for `listChildren` (direct children are the depth-1 rows). */
  listDescendants?(rootSessionId: string, signal?: AbortSignal): Promise<readonly SubagentDescendantEntryView[]>
}

/** One `listChildren` catalog row (SubagentCatalogEntry, structural). */
export interface SubagentCatalogEntryView {
  readonly id: string
  readonly createdAt: number
  readonly mode: 'one-shot' | 'continuable' | 'unknown'
  readonly label?: string
  /** Sibling-unique path name from catalog payload v3 (`reviewer/checker`);
   *  absent on historical entries. */
  readonly name?: string
}

/** One `listDescendants` row (SubagentDescendantListEntry, structural). A
 *  diagnostic row reports an unreadable branch instead of a child. */
export interface SubagentDescendantEntryView {
  readonly kind: 'child' | 'diagnostic'
  readonly id: string
  readonly mode?: 'one-shot' | 'continuable' | 'external' | 'unknown'
  readonly label?: string
  readonly name?: string
  readonly parentId?: string
  readonly depth?: number
  /** Slash-separated names from the requested root; absent when the child or
   *  an ancestor below the root has no name. */
  readonly path?: string
  readonly activity?: 'running' | 'inactive'
}

/** One direct child of a parent session, normalized across the host service
 *  generations. 0.2.2-rc.2 removed the service's `listChildren` and kept the
 *  recursive `listDescendants`; that parent's direct children are its
 *  `parentId`-matching rows. */
export interface DirectChildView {
  readonly id: string
  readonly mode: 'one-shot' | 'continuable' | 'external' | 'unknown'
  readonly label?: string
  readonly name?: string
  /** Turn activity when the host states it (recursive rows only). */
  readonly activity?: 'running' | 'inactive'
}

/**
 * Read one parent's direct children through whichever roster method the host
 * service serves (shape probe, not version gate). Rejects when neither the
 * legacy `listChildren` nor the rc.2 `listDescendants` exists, so a missing
 * service is never mistaken for an empty roster.
 */
export async function listDirectChildren(
  service: SubagentsServiceView | undefined,
  parentSessionId: string,
  signal?: AbortSignal,
): Promise<readonly DirectChildView[]> {
  if (service?.listChildren !== undefined) {
    const rows = await service.listChildren(parentSessionId, signal)
    return rows.map(row => ({
      id: row.id,
      mode: row.mode,
      ...(row.label === undefined ? {} : { label: row.label }),
      ...(row.name === undefined ? {} : { name: row.name }),
    }))
  }
  if (service?.listDescendants !== undefined) {
    const rows = await service.listDescendants(parentSessionId, signal)
    return rows.flatMap(row => row.kind !== 'child' || row.parentId !== parentSessionId
      ? []
      : [{
          id: row.id,
          mode: row.mode ?? 'unknown',
          ...(row.label === undefined ? {} : { label: row.label }),
          ...((row.path ?? row.name) === undefined ? {} : { name: row.path ?? row.name }),
          ...(row.activity === undefined ? {} : { activity: row.activity }),
        }])
  }
  throw new Error('dsh-tui: the subagents continuation service is unavailable')
}

interface ProjectionDependencies {
  rowIds: { value: number }
  agent(): Agent
  subagents(): SubagentsServiceView | undefined
  /** Optional child metadata lookup; failures must not suppress spawning. */
  lookupChild(id: string): { status?: string; session?: unknown; options?: { provider?: string; model?: string } } | undefined
  /** Aborted when the channel owner releases: cancels a prompt that has not
   *  been accepted yet (an accepted child inbox belongs to the continuation
   *  manager from then on). */
  ownerSignal?: AbortSignal
  /** The DSH child transcript source (docs/dsh-child-transcript.md),
   *  injected only when the host composition serves session persistence.
   *  Its presence is the `SubagentControl.history` capability: the shared
   *  transcript tab renders exactly when it exists, with no backend-specific
   *  UI. The reader re-captures parent identity, binding generation and
   *  child ownership on every call, so a plain pass-through is fence-safe. */
  readChildTranscript?: (agentId: string, window?: SubagentTranscriptWindow) => Promise<SubagentTranscriptPage | null>
  /** The host `tokenUsage` whole value for one live child Session
   *  (`sessionProjections.snapshot(session, ['tokenUsage'])`). Read once at
   *  link/start as the baseline the change feed cannot replay; the feed is
   *  authoritative afterwards. Optional: a composition without the meter
   *  simply shows `—`. */
  tokenTotals?(session: unknown): SubagentTokenTotals | undefined
  /** The host `tokenUsage` change feed, already mapped to display totals and
   *  filtered to that key by the caller. Every delivery is routed by the
   *  child session it names, so a sibling tree's value can never land here.
   *  Returns the unsubscribe the projection's `dispose` calls. */
  watchTokenUsage?(listener: (session: unknown, totals: SubagentTokenTotals) => void): () => void
  /** Historical cumulative totals of a child with no live Session:
   *  `sessionPersistence.stat` -> the host projection cache read
   *  (`sessionProjections.getProjectionsFromCache(header, ['tokenUsage'])`,
   *  legacy `sessionProjectionCache.cachedSnapshot`). Zero log reads;
   *  `undefined` = nothing to show. */
  historicalTotals?(agentId: string): Promise<SubagentTokenTotals | undefined>
  /** The last settled request of a child with no live Session, read from the
   *  child log's bounded tail through the same fold the live path uses. */
  historicalLast?(agentId: string): Promise<SubagentTokenUsage | undefined>
}

/**
 * Keep each parked parent's reducer alive, including session links and the
 * stream attempt/settlement cursor. A display snapshot cannot resume either
 * a run epoch or an in-flight assistant attempt faithfully.
 */
export function createSubagentProjection(getState: () => ProjectionState, deps: ProjectionDependencies) {
  type Projection = ReturnType<typeof createSessionSubagentProjection>
  const parked = new Map<Agent, Projection>()
  const hidden: ProjectionState = { rows: [], subagents: [], subagentCost: [], emit() {}, emitStream() {} }
  const make = (): Projection => {
    const projection = createSessionSubagentProjection(
      () => active === projection ? getState() : hidden,
      { ...deps, visible: () => active === projection },
    )
    return projection
  }
  let active = make()
  let activeParent = deps.agent()
  let restored = false
  /** One host feed for every parked reducer: each delivery is routed by the
   *  child session it names, so an unowned session (a sibling tree, a peer
   *  top-level session) finds no reducer and is dropped. */
  const offTokenUsage = deps.watchTokenUsage?.((session, totals) => {
    for (const projection of [...parked.values(), active]) {
      if (projection.applyTokenTotals(session, totals)) return
    }
  })

  const childProjection = (id: string, parent?: object | null, parentSessionId?: string): Projection | undefined => {
    // rc.2 names the direct creator in the payload but dispatches on its
    // exact live tree root. A durable id alone cannot authenticate a carrier
    // from an older activation of that tree.
    if (parentSessionId !== undefined) {
      const service = deps.subagents()
      const matches = (agent: Agent): boolean => {
        if (String(agent.session.id) !== parentSessionId || parent == null) return false
        if (service?.rootOf === undefined) return parent === agent
        try { return service.rootOf(agent) === parent }
        catch { return false }
      }
      if (matches(activeParent)) return active
      for (const [agent, projection] of parked) if (matches(agent)) return projection
      return undefined
    }
    // A lifecycle carrier names the DIRECT delegating parent. Its visibility
    // filter also admits ancestors, which is not evidence of ownership.
    if (parent != null) return parent === activeParent ? active : parked.get(parent as Agent)
    for (const projection of parked.values()) if (projection.store.has(id)) return projection
    if (active.store.has(id)) return active
    // Legacy unkeyed delivery can still resolve a child through established
    // catalog membership or the registry's durable parent-session lineage.
    let session: unknown
    try { session = deps.lookupChild(id)?.session } catch { /* discovery may arrive later */ }
    const parentId = (session as { header?: { parentSession?: unknown } } | undefined)?.header?.parentSession
    if (typeof parentId === 'string') {
      for (const [parentAgent, projection] of parked) if (String(parentAgent.session.id) === parentId) return projection
      return String(activeParent.session.id) === parentId ? active : undefined
    }
    // Omitted parent is only for direct callers that already scope events.
    // Transport passes null for an unkeyed event; never guess its ownership.
    return parent === undefined ? active : undefined
  }
  /** DSH Session id of a bus carrier session, when it carries one. */
  const sessionIdOf = (session: unknown): string | undefined => {
    const id = (session as { id?: unknown } | null | undefined)?.id
    return typeof id === 'string' ? id : undefined
  }

  const park = (agent: Agent): void => {
    active.dropRows()
    parked.set(agent, active)
  }
  const restore = (agent: Agent): void => {
    const previous = parked.get(agent)
    if (previous === undefined) return
    parked.delete(agent)
    active = previous
    activeParent = agent
    restored = true
    for (const saved of active.store.snapshot()) {
      if (saved.status !== 'running' && saved.status !== 'starting') continue
      let child: ReturnType<typeof deps.lookupChild>
      try { child = deps.lookupChild(saved.agentId) } catch { continue }
      if (child !== undefined && child.status !== 'running') active.store.patch(saved.agentId, { status: 'unknown' })
      // The feed only reports CHANGES: a resumed child whose totals were last
      // written before this process started needs the bind snapshot.
      active.syncTokenBaseline(saved.agentId)
    }
  }
  /**
   * The addressable roster: the parent's durable direct-child catalog,
   * filtered to continuable children only. One-shot, external, unknown-mode
   * and diagnostic rows are not addressable (fail closed), and a missing
   * continuation service rejects instead of answering an empty roster.
   *
   * The roster read is probed by shape, not version: 0.2.2-rc.2 removed the
   * service's `listChildren` and kept only the recursive `listDescendants`
   * (direct children = depth 1). Older hosts serve `listChildren` directly.
   */
  const listTargets = async (): Promise<readonly AgentIdentity[]> => {
    const service = deps.subagents()
    const parentSessionId = String(deps.agent().session.id)
    const identityOf = (id: string, info: { name?: string; label?: string }): AgentIdentity => {
      const status = active.store.get(id)?.status
      return {
        agentId: id,
        sessionId: id,
        ...(info.name === undefined ? {} : { name: info.name }),
        ...(info.label === undefined ? {} : { label: info.label }),
        mode: 'continuable' as const,
        ...(status === undefined ? {} : { status }),
      }
    }
    const children = await listDirectChildren(service, parentSessionId)
    return children
      .filter(child => child.mode === 'continuable')
      .map(child => identityOf(child.id, { name: child.name, label: child.label }))
  }

  return {
    get store() { return active.store },
    get pendingTaskDescriptions() { return active.pendingTaskDescriptions },
    control: {
      interrupt: (id: string) => active.control.interrupt(id),
      // The view-triggered historical backfill: the views hold the
      // current session's control, so it delegates to the active reducer.
      requestTokens: (id: string, scope?: SubagentTokenRequestScope) => active.control.requestTokens?.(id, scope),
      // The shared transcript page source: the capability exists exactly
      // when the injected reader does.
      ...(deps.readChildTranscript === undefined ? {} : { history: deps.readChildTranscript }),
      message: {
        via: 'direct-continuable',
        // The prompt control plane takes both deliveries natively; the
        // composer shows steer for Ctrl+Enter only because this says so.
        steer: true,
        listTargets,
        submit: input => active.submitPrompt(input),
        messages: () => [...active.agentMessages],
      } satisfies AgentMessageControl,
    },
    onSessionEvent(session: unknown, event: { type?: string }): boolean {
      let handled = false
      const parentId = sessionIdOf(session)
      if (session === activeParent.session) {
        active.onParentEvent(event, false, parentId)
        handled = true
      }
      for (const [parent, projection] of parked) {
        if (session === parent.session) {
          projection.onParentEvent(event, false, parentId)
          handled = true
        }
        if (projection.onSessionEvent(session, event)) handled = true
      }
      return active.onSessionEvent(session, event) || handled
    },
    onStreamFrame(agent: unknown, frame: AssistantStreamFrame): boolean {
      for (const projection of parked.values()) if (projection.onStreamFrame(agent, frame)) return true
      return active.onStreamFrame(agent, frame)
    },
    onStart(info: Parameters<Projection['onStart']>[0] & { parentSessionId?: string }, parent?: object | null) { childProjection(info.id, parent, info.parentSessionId)?.onStart(info) },
    onEnd(info: Parameters<Projection['onEnd']>[0] & { parentSessionId?: string }, parent?: object | null) { childProjection(info.id, parent, info.parentSessionId)?.onEnd(info) },
    onParentEvent: (event: unknown) => active.onParentEvent(event),
    bootstrapFromLog(events: readonly unknown[]) {
      // Live parked reducers already consumed this log. Re-folding historical
      // workflow edges would overwrite the current epoch and its settlement.
      if (!restored) active.bootstrapFromLog(events, sessionIdOf(activeParent.session))
      else active.syncNow()
    },
    syncNow: () => active.syncNow(),
    flush: () => active.flush(),
    dropRows: () => active.dropRows(),
    park, restore,
    forget(agent: Agent) { parked.delete(agent) },
    dispose() { offTokenUsage?.(); parked.clear(); active.reset() },
    // The outgoing reducer is NOT reset here: a switch that keeps the previous
    // Agent parks it first (`park`), and its store is exactly what the later
    // `restore` re-activates. A switch that keeps nothing simply abandons the
    // reference; its lifetime fence only fires on `dispose` (the whole
    // projection is torn down).
    reset() { active = make(); activeParent = deps.agent(); restored = false; getState().subagents = []; getState().subagentCost = [] },
  }
}

/** Current-session subagent store, row projection and frame-batched stream
 * bridge. The owning channel installs transport subscriptions; this module
 * only accepts scoped events and never captures a replaceable agent itself.
 *
 * Discovery comes from three seams so the dashboard can mirror EVERY child
 * the session dispatched (issue #966):
 *  1. `subagent/start`/`subagent/end` bus edges — per-run lifecycle of
 *     one-shot runs and continuable epochs, paired by `runId`;
 *  2. parent-session durable events — `subagent/catalog` (child creation
 *     fact, written for every child) and `tool-workflow/agent-start|end`
 *     (workflow/ralph members, which never emit subagent edges) — received
 *     live AND folded from the log at bind/resume so a restart no longer
 *     blanks the panel;
 *  3. lazy registry back-fill — a child session event or stream frame whose
 *     session link was never established is resolved through the agents
 *     registry on arrival, healing one-shot `lookupChild` misses.
 * Transcript cards are gated to children discovered while LIVE: a resumed
 * session's historical children appear in the dashboard without flooding the
 * replayed transcript with cards that the durable log never contained. */
function createSessionSubagentProjection(
  getState: () => ProjectionState,
  deps: ProjectionDependencies & { visible(): boolean },
) {
  const store = new SubagentActivityStore()
  /** Observed agent↔agent relay facts and prompt receipts of this parent,
   *  oldest first, folded by durable message id. */
  const agentMessages: AgentMessageView[] = []
  const rowsByAgentId = new Map<string, ChatRow>()
  /** Last immutable `SubagentState` snapshot synced into each transcript row. */
  const syncedSubByAgentId = new Map<string, SubagentState>()
  /** Whole-second duration last written for each running transcript row. */
  const syncedDurationSecByAgentId = new Map<string, number>()
  /** Empty entries reserve starts whose ambiguous description was discarded. */
  const pendingTaskDescriptions: string[] = []
  let evictedDescriptionCount = 0
  /** Workflow member identity: `tool-workflow/agent-end` carries no childId,
   * so member starts remember `runId:seq` → agentId for their settlement. */
  const workflowMembers = new Map<string, string>()
  /** Children that earned a transcript card (live discovery only). */
  const cardedIds = new Set<string>()
  let streamDirty = false
  /** Lifetime fence for view-triggered historical reads: `dispose` retires
   *  the whole projection, and a late answer must not write into its state. */
  let live = true
  /** One historical backfill per agent and scope. A miss is final, so a row
   *  showing `—` never re-reads the cache/tail on every mount. */
  const tokenBackfill = new Map<string, 'loading' | 'ready' | 'unavailable'>()
  /** Rows whose current run started in this process. Their last-request slot
   *  belongs to that run; the persisted tail may only hold a previous run's
   *  sample until the new run settles its first request. */
  const startedRuns = new Set<string>()

  const syncRows = (snapshot: readonly SubagentState[] = store.snapshot()): void => {
    const state = getState()
    const now = Date.now()
    let rowsDirty = false
    for (const sub of snapshot) {
      if (!cardedIds.has(sub.agentId)) continue
      let row = rowsByAgentId.get(sub.agentId)
      const isNewRow = row === undefined
      const settled = sub.completedAt !== undefined || (sub.status !== 'running' && sub.status !== 'starting')
      const durationMs = sub.completedAt !== undefined ? sub.completedAt - sub.startedAt : now - sub.startedAt
      const durationSec = Math.floor(durationMs / 1000)
      if (!isNewRow && syncedSubByAgentId.get(sub.agentId) === sub) {
        if (settled || syncedDurationSecByAgentId.get(sub.agentId) === durationSec) {
          continue
        }
      }
      if (!row) {
        row = { id: deps.rowIds.value++, kind: 'subagent', text: sub.description, subagent: undefined }
        rowsByAgentId.set(sub.agentId, row)
        state.rows.push(row)
      }
      const view: SubagentRow = {
        agentId: sub.agentId, runId: sub.runId, description: sub.description,
        ...(sub.name === undefined ? {} : { name: sub.name }),
        ...(sub.mode === undefined ? {} : { mode: sub.mode }),
        provider: sub.provider, model: sub.model || 'default', effort: sub.effort,
        status: sub.status, startedAt: sub.startedAt, completedAt: sub.completedAt,
        durationMs,
        outputLines: sub.output.slice(-3), toolCalls: sub.toolCalls, tokens: sub.tokens,
        cumulativeTokens: sub.cumulativeTokens,
        hostMetered: sub.hostMetered,
        summary: sub.summary, stopReason: sub.stopReason, error: sub.error,
      }
      row.subagent = view
      row.text = sub.description
      syncedSubByAgentId.set(sub.agentId, sub)
      syncedDurationSecByAgentId.set(sub.agentId, durationSec)
      markChannelReadDirty(row)
      rowsDirty = true
    }
    if (rowsDirty) markChannelReadDirty(state.rows)
  }
  const syncNow = (): void => {
    streamDirty = false
    if (!deps.visible()) return
    const snapshot = store.snapshot()
    const state = getState()
    state.subagents = snapshot
    // 费用快照随 dashboard 一起镜像：StatusLine/BalanceReportRow 从这里读
    // 子代理按 (provider, model) 的 durable 用量桶。与 subagents 同在 visible
    // 守卫之后——停靠父级的费用留在自己的 store 里，restore 时重新镜像。
    state.subagentCost = store.costSnapshot().entries
    syncRows(snapshot)
  }
  const flush = (): boolean => {
    if (!streamDirty) return false
    syncNow()
    return true
  }
  /** Refresh one tracked child's cumulative value from the host snapshot.
   *  The change feed only reports changes, so a bind/start (or a resumed
   *  session) needs this read to show totals that were last published before
   *  this process started. A missing service or a throwing read is not fatal:
   *  the row simply stays without a cumulative reading (`—`). */
  const syncTokenBaseline = (agentId: string): void => {
    if (deps.tokenTotals === undefined || !store.has(agentId)) return
    let child: ReturnType<typeof deps.lookupChild>
    try { child = deps.lookupChild(agentId) } catch { return }
    const session = child?.session
    if (session === undefined || session === null) return
    let totals: SubagentTokenTotals | undefined
    try { totals = deps.tokenTotals(session) } catch { return }
    if (totals === undefined) return
    store.setCumulativeTokens(agentId, totals)
    syncNow()
    getState().emit()
  }
  /** One host `tokenUsage` delivery, applied only to the reducer that owns
   *  the child session it names. Returns whether it was owned here. */
  const applyTokenTotals = (session: unknown, totals: SubagentTokenTotals): boolean => {
    const agentId = store.getSubagentIdBySession(session)
    if (agentId === undefined || !store.has(agentId)) return false
    // `setCumulativeTokens` is already value-idempotent; a duplicate delivery
    // (the bind snapshot followed by the same feed value) costs one sync only.
    store.setCumulativeTokens(agentId, totals)
    syncNow()
    getState().emit()
    return true
  }
  /** One backfill per agent and scope: a miss is final, a live reading that
   *  lands while the read is in flight wins, and an answer that arrives after
   *  this reducer is retired is dropped. */
  const backfillTokens = <T>(
    agentId: string,
    scope: 'cumulative' | 'last',
    read: (id: string) => Promise<T | undefined>,
    apply: (value: T) => boolean,
  ): void => {
    if (!live) return
    const key = `${scope}:${agentId}`
    if (tokenBackfill.has(key)) return
    tokenBackfill.set(key, 'loading')
    void read(agentId).then(value => {
      if (!live || !store.has(agentId)) return
      if (value === undefined) {
        tokenBackfill.set(key, 'unavailable')
        return
      }
      if (!apply(value)) {
        // The value lost to a newer reading or to a run that started mid-read:
        // drop the dedupe entry so a later view can ask again.
        tokenBackfill.delete(key)
        return
      }
      tokenBackfill.set(key, 'ready')
      syncNow()
      getState().emit()
    }, error => {
      if (!live) return
      if (error instanceof Error && error.name === STALE_CHILD_READ_ERROR) {
        // The binding changed mid-read: the answer is not a property of the
        // restored row, so let a later view retry once the binding returns.
        tokenBackfill.delete(key)
        return
      }
      tokenBackfill.set(key, 'unavailable')
    })
  }
  /** View-triggered historical cumulative backfill. */
  const ensureTokenTotals = (agentId: string): void => {
    const read = deps.historicalTotals
    if (read === undefined) return
    const state = store.get(agentId)
    if (state === undefined || state.cumulativeTokens !== undefined) return
    backfillTokens(agentId, 'cumulative', read, totals => {
      // The read is async: a live feed delivery may have filled the field
      // meanwhile, and the older history must not overwrite the newer reading.
      // The cumulative spans runs by design, so a run that started mid-read
      // does not reject it.
      if (store.get(agentId)?.cumulativeTokens !== undefined) return false
      store.setCumulativeTokens(agentId, totals)
      return true
    })
  }
  /** View-triggered historical last-request backfill (detail only). */
  const ensureLastUsage = (agentId: string): void => {
    const read = deps.historicalLast
    if (read === undefined) return
    const state = store.get(agentId)
    if (state === undefined || state.tokens !== undefined) return
    // A run started in this process owns the last slot from its start: a
    // historical tail read can only see the prior run's sample until this run
    // settles its own request, so the row stays `—` meanwhile.
    if (startedRuns.has(agentId)) return
    const run = state.runId
    backfillTokens(agentId, 'last', read, sample => {
      const current = store.get(agentId)
      if (current?.tokens !== undefined) return false
      if (current?.runId !== run) return false
      store.setTokens(agentId, sample)
      return true
    })
  }
  const requestTokens = (agentId: string, scope: SubagentTokenRequestScope = 'all'): void => {
    if (scope === 'cumulative' || scope === 'all') ensureTokenTotals(agentId)
    if (scope === 'last' || scope === 'all') ensureLastUsage(agentId)
  }
  /** A relay delivered into a tracked child: the durable
   *  AgentMessageSource names the sending session, the receiving side is
   *  this child. An admitted relay is 'queued', since nothing stronger is
   *  provable from the log alone; a plain user/message (no relay source)
   *  never becomes one. */
  const noteChildRelay = (childId: string, event: unknown): void => {
    const raw = (event as { readonly data?: { readonly id?: unknown; readonly source?: unknown; readonly content?: unknown } }).data
    if (raw === undefined || typeof raw.id !== 'string' || raw.id === '') return
    // compat(dsh 0.2.0, log): a 0.2.0 mailbox delivery reads as the relay it became.
    const data = teamMailboxAsRelay(raw)
    const relay = agentRelaySourceOf(data.source)
    if (relay === undefined) return
    foldAgentMessage(agentMessages, {
      messageId: raw.id,
      from: relay.senderSessionId,
      to: childId,
      via: 'agent-relay',
      text: relayTextOf(data.source, data.content),
      state: 'queued',
      ...(typeof (event as { seq?: unknown }).seq === 'number' ? { sourceRef: `seq:${(event as { seq: number }).seq}` } : {}),
      observedAt: eventTime(event) ?? Date.now(),
    })
  }

  /** A child session's own descriptor can beat the host's spawn edge. With no
   *  row to attribute it to the label would be lost for good — an external
   *  child never gets a catalog to re-state it — so park it under the session
   *  id (the child id the host links rows by) for the row born later to adopt. */
  const rememberEarlyLabel = (session: unknown, event: { type?: string }): void => {
    if (event.type !== 'subagent/descriptor') return
    const sessionId = (session as { id?: unknown } | null | undefined)?.id
    const label = (event as unknown as { data?: { label?: unknown } }).data?.label
    if (typeof sessionId !== 'string' || sessionId === '') return
    store.holdKeyedLabel(sessionId, label)
  }
  const onSessionEvent = (session: unknown, event: { type?: string }): boolean => {
    let id = store.getSubagentIdBySession(session)
    if (id === undefined) id = backfillSessionLink(session)
    if (id === undefined) {
      rememberEarlyLabel(session, event)
      return false
    }
    if (event.type === 'user/message') noteChildRelay(id, event)
    store.onSessionEvent(id, event)
    if (event.type === 'assistant/chunk') {
      streamDirty = true
      getState().emitStream()
    } else {
      syncNow()
      getState().emit()
    }
    return true
  }
  // 0.1.5 live stream frames for child agents: the payload carries the Agent
  // (not its session), so resolve the subagent through its bound session.
  const onStreamFrame = (agent: unknown, frame: AssistantStreamFrame): boolean => {
    const session = (agent as { session?: unknown } | null | undefined)?.session
    let id = session !== undefined && session !== null ? store.getSubagentIdBySession(session) : undefined
    if (id === undefined && session !== undefined && session !== null) id = backfillSessionLink(session)
    if (id === undefined) return false
    store.onStreamFrame(id, frame)
    if (frame.type === 'chunk') {
      streamDirty = true
      getState().emitStream()
    } else {
      syncNow()
      getState().emit()
    }
    return true
  }
  /** Heal a missing session→agent link through the agents registry. The
   * start-time lookup is one-shot; a miss (service not yet mounted, child not
   * yet registered) previously left the child's events permanently
   * unattributed — its row then never left `running`. Only rows the store
   * already tracks are linked: the registry also holds peer top-level
   * sessions (a parked `/bg` agent streams on the same bus) that must never
   * become dashboard rows. */
  const backfillSessionLink = (session: unknown): string | undefined => {
    const sessionId = (session as { id?: unknown } | null | undefined)?.id
    if (typeof sessionId !== 'string' || !store.has(sessionId)) return undefined
    let child: ReturnType<typeof deps.lookupChild> | undefined
    try { child = deps.lookupChild(sessionId) } catch { return undefined }
    if (!child || child.session !== session) return undefined
    // Registry presence is not liveness: a continuable child stays
    // registered while idle. Only a running child upgrades a discovered row
    // and earns a transcript card; the session link itself is established
    // regardless so attribution heals the moment it starts streaming.
    const running = child.status === 'running'
    if (running && store.get(sessionId)?.status === 'unknown') store.patch(sessionId, { status: 'running' })
    store.linkSession(sessionId, session)
    if (running) cardedIds.add(sessionId)
    return sessionId
  }
  /** Register a discovered child and, when the agents registry currently
   * holds it RUNNING (idle continuable children stay registered without
   * being live), bind its session so streaming state flows. */
  const discover = (childId: string, info: { label?: string; name?: string; childCreatedAt?: number; provider?: string; runId?: string; mode?: 'one-shot' | 'continuable' | 'unknown' }): void => {
    let child: ReturnType<typeof deps.lookupChild> | undefined
    try { child = deps.lookupChild(childId) } catch { child = undefined }
    const running = child?.status === 'running'
    store.onDiscovered(childId, {
      label: info.label,
      name: info.name,
      childCreatedAt: info.childCreatedAt,
      live: running,
      provider: info.provider ?? child?.options?.provider,
      model: child?.options?.model,
      ...(info.mode === undefined ? {} : { mode: info.mode }),
    })
    if (info.runId !== undefined) store.patch(childId, { runId: info.runId })
    if (child?.session) store.linkSession(childId, child.session)
    if (running) {
      cardedIds.add(childId)
      // A live child's baseline is one registry read. Historical (idle)
      // children are read on demand instead: a resume with 100 of them must
      // not mirror 100 rows before the first paint.
      syncTokenBaseline(childId)
    }
  }
  /** Durable session events stamp their own wall time; a fold from the log
   * must not date a historical child at resume time. */
  const eventTime = (event: unknown): number | undefined => {
    const time = (event as { time?: unknown } | null | undefined)?.time
    return typeof time === 'number' ? time : undefined
  }
  /** Parent-session durable discovery events, live or folded from the log. */
  const onParentEvent = (event: unknown, historical = false, parentSessionId?: string): void => {
    if (!event || typeof event !== 'object') return
    const ev = event as { type?: string; seq?: unknown; data?: { childId?: unknown; childCreatedAt?: unknown; label?: unknown; mode?: unknown; runId?: unknown; seq?: unknown; outcome?: unknown; name?: unknown; arguments?: unknown; id?: unknown; source?: unknown; content?: unknown } }
    const data = ev.data ?? {}
    const childId = typeof data.childId === 'string' ? data.childId : undefined
    if (ev.type === 'user/message') {
      // A relay delivered into this parent: the durable AgentMessageSource
      // names the sending session. Plain user text, injected context and
      // settlement notices are not relays; they stay invisible here, just as
      // the translator keeps them out of bubbles.
      // compat(dsh 0.2.0, log): a 0.2.0 mailbox delivery reads as the relay it became.
      const delivered = teamMailboxAsRelay(data)
      const relay = agentRelaySourceOf(delivered.source)
      if (relay !== undefined && typeof data.id === 'string' && data.id !== '') {
        foldAgentMessage(agentMessages, {
          messageId: data.id,
          from: relay.senderSessionId,
          ...(parentSessionId === undefined ? {} : { to: parentSessionId, parentSessionId }),
          via: 'agent-relay',
          text: relayTextOf(delivered.source, delivered.content),
          state: 'queued',
          ...(typeof ev.seq === 'number' ? { sourceRef: `seq:${ev.seq}` } : {}),
          observedAt: eventTime(event) ?? Date.now(),
        })
      }
      return
    }
    if (ev.type === 'tool/call') {
      if (!historical && typeof data.name === 'string' && isSubagentToolName(data.name) && typeof data.arguments === 'string') {
        try {
          const args = JSON.parse(data.arguments) as { description?: unknown }
          if (typeof args.description === 'string' && args.description) {
            if (pendingTaskDescriptions.length >= MAX_PENDING_TASK_DESCRIPTIONS) {
              pendingTaskDescriptions.shift()
              evictedDescriptionCount += 1
            }
            pendingTaskDescriptions.push(args.description)
          }
        } catch { /* malformed arguments do not describe a child */ }
      }
      return
    } else if (ev.type === 'subagent/catalog') {
      if (childId === undefined) return
      const rawMode = typeof data.mode === 'string' ? data.mode : undefined
      const rawName = typeof data.name === 'string' && data.name !== '' ? data.name : undefined
      discover(childId, {
        label: typeof data.label === 'string' ? data.label : undefined,
        // v3 adds the sibling-unique (path) name; older payloads carry none.
        name: rawName,
        childCreatedAt: typeof data.childCreatedAt === 'number' ? data.childCreatedAt : eventTime(event),
        // v0 rows carry no mode; v1 also retains 'unknown' children.
        ...(rawMode === 'one-shot' || rawMode === 'continuable' || rawMode === 'unknown' ? { mode: rawMode } : {}),
      })
    } else if (ev.type === 'tool-workflow/agent-start') {
      if (childId === undefined || typeof data.runId !== 'string' || typeof data.seq !== 'number') return
      const memberKey = `${data.runId}:${data.seq}`
      workflowMembers.set(memberKey, childId)
      discover(childId, {
        label: typeof data.label === 'string' ? data.label : undefined,
        childCreatedAt: eventTime(event),
        provider: 'workflow',
        runId: memberKey,
      })
    } else if (ev.type === 'tool-workflow/agent-end') {
      if (typeof data.runId !== 'string' || typeof data.seq !== 'number') return
      const agentId = workflowMembers.get(`${data.runId}:${data.seq}`)
      if (agentId === undefined) return
      // The durable end event stamps the historical wall time; folding it
      // must close the member at that time, not at fold/resume time.
      const endedAt = eventTime(event)
      if (data.outcome === 'failed') store.onFailed(agentId, 'failed', endedAt)
      else if (data.outcome === 'cancelled') store.onCancelled(agentId, 'cancelled', undefined, endedAt)
      else store.onCompleted(agentId, undefined, undefined, endedAt)
    } else {
      return
    }
    if (!historical) {
      syncNow()
      getState().emit()
    }
  }
  /** Seed the dashboard from the durable parent log at bind/resume: catalog
   * children and workflow members survive a restart. Historical children the
   * registry no longer holds stay card-less (dashboard-only, `unknown`). */
  const bootstrapFromLog = (events: readonly unknown[], parentSessionId?: string): void => {
    if (!Array.isArray(events)) return
    try {
      for (const event of events) onParentEvent(event, true, parentSessionId)
    } catch { /* bootstrap is best-effort discovery; live events remain authoritative */ }
    syncNow()
  }
  const onStart = (info: { id: string; runId?: string; provider: string; local?: boolean }): void => {
    if (!info?.id) return
    startedRuns.add(info.id)
    // The fact that the host spawned a child is authoritative even when its
    // optional discovery seam is absent, unloading, or throws.
    // The queue is keyed by nothing, so only a NEW run may consume a term from
    // it: a re-announced edge for the same runId (a continuable epoch's
    // refresh) must leave the queue alone, or every later row shifts by one.
    // An edge without a run key is itself such a refresh (the store's epoch
    // rule) — only a real, different key opens a new epoch.
    const knownRunId = store.runIdOf(info.id)
    // A row that does not exist yet is a fresh run even when the edge carries
    // no run key: the store's refresh rule is about a row it already tracks,
    // and treating the first edge of an untracked child as a refresh would
    // skip its term and hand that term to the next spawn instead.
    const freshRun = !store.has(info.id)
      || (info.runId !== undefined && (knownRunId === undefined || knownRunId !== info.runId))
    // A queued term is a first-frame guess; `subagent/catalog`'s childId-keyed
    // label is the authority and corrects it in the store (describeFromLabel).
    // A row a keyed label already settled still consumes the term here — the
    // store drops it instead of applying it, so the FIFO stays aligned.
    //
    // The queue carries no childId, so a term is only usable while exactly one
    // delegation is outstanding. With two or more, any pick is a coin flip
    // that puts a concurrent child's name on this card until its keyed label
    // arrives. Discard the text, but retain every unmatched start slot: a new
    // call can arrive before the rest of this batch starts. Forgetting those
    // slots would let an older start consume that new call's title.
    let description: string | undefined
    if (freshRun) {
      if (evictedDescriptionCount + pendingTaskDescriptions.length > 1) pendingTaskDescriptions.fill('')
      if (evictedDescriptionCount > 0) evictedDescriptionCount -= 1
      else description = pendingTaskDescriptions.shift() || undefined
    }
    store.onSpawned(info.id, info.provider || 'subagent', info.provider, {
      ...(freshRun ? { runId: info.runId } : {}),
      local: info.local,
      startedAt: Date.now(),
      ...(description === undefined ? {} : { description, descriptionFromQueue: true }),
    })
    cardedIds.add(info.id)
    try {
      const child = deps.lookupChild(info.id)
      if (child?.session) {
        store.linkSession(info.id, child.session)
        const model = child.options?.model ?? child.options?.provider
        if (model) store.patch(info.id, { model, provider: child.options?.provider ?? info.provider })
        // The bind baseline: a resumed running child changes no projection
        // value, so the feed alone would leave its card without totals.
        syncTokenBaseline(info.id)
      }
    } catch { /* child enrichment is optional; the spawn remains visible */ }
    syncNow()
    getState().emit()
  }
  const onEnd = (info: { id: string; runId?: string; stopReason: string; lastAssistantMessage?: unknown[] }): void => {
    if (!info?.id) return
    // Host ordering guarantee: a continuable epoch's `subagent/end` may be
    // published AFTER the next epoch's `subagent/start` already arrived (the
    // parent delivery runs before the ownership release). An end that names a
    // runId this row no longer holds belongs to that earlier epoch — the new
    // run must keep running.
    if (info.runId !== undefined) {
      const current = store.get(info.id)
      if (current?.runId !== undefined && current.runId !== info.runId) return
    }
    const output = Array.isArray(info.lastAssistantMessage)
      ? info.lastAssistantMessage.map(block => typeof block === 'object' && block !== null && 'text' in block ? String((block as { text?: unknown }).text ?? '') : '').filter(Boolean).join('\n')
      : ''
    store.flushOutput(info.id)
    if (info.stopReason === 'completed') store.onCompleted(info.id, output, info.stopReason)
    else if (info.stopReason === 'cancelled' || info.stopReason === 'aborted') store.onCancelled(info.id, info.stopReason, output)
    else store.onFailed(info.id, info.stopReason || 'Unknown error')
    syncNow()
    getState().emit()
  }
  /**
   * The direct continuable prompt: one browser-authored message through
   * the continuation manager, whose rules cover exact-parent authority,
   * cold resume and inbox admission; this facade only shapes the request
   * and folds the receipt. An accepted inbox is 'queued', never more; a
   * failure maps to the stable vocabulary.
   */
  const submitPrompt = async (input: AgentMessageSubmitInput): Promise<AgentMessageSubmitResult> => {
    const service = deps.subagents()
    if (service?.prompt === undefined) return { ok: false, reason: 'unavailable' }
    const text = input.text.trim()
    if (text === '') return { ok: false, reason: 'failed', message: 'empty text' }
    // Fail closed on a child this roster already knows cannot take a
    // continuation; the service re-checks with full authority regardless.
    if (store.get(input.targetId)?.mode === 'one-shot') return { ok: false, reason: 'not-resumable' }
    const parentSessionId = String(deps.agent().session.id)
    const requestId = `tui-${randomUUID()}`
    const signals = [new AbortController().signal, deps.ownerSignal, input.signal].filter((signal): signal is AbortSignal => signal !== undefined)
    try {
      const receipt = await service.prompt(
        {
          requestId,
          parentSessionId,
          childSessionId: input.targetId,
          mode: 'continuable',
          delivery: input.delivery,
          content: [{ type: 'text', text }],
        },
        AbortSignal.any(signals),
      )
      foldAgentMessage(agentMessages, {
        messageId: receipt.messageId,
        intentId: requestId,
        from: 'user',
        to: input.targetId,
        via: 'direct-continuable',
        text,
        state: 'queued',
        sourceRef: receipt.messageId,
        observedAt: Date.now(),
        parentSessionId,
      })
      syncNow()
      getState().emit()
      return { ok: true, intentId: requestId, messageId: receipt.messageId, state: 'queued' }
    } catch (error) {
      return agentMessageFailureOf(error)
    }
  }

  const control: SubagentControl = {
    interrupt(agentId) {
      const child = store.get(agentId)
      const target = child?.sessionId ?? agentId
      const runtime = deps.subagents()
      if (!runtime?.interrupt || !target) return false
      try {
        runtime.interrupt(target, { kind: 'ancestor', agent: deps.agent() })
        store.onCancelled(agentId, 'interrupted')
        syncNow()
        getState().emit()
        return true
      } catch { return false }
    },
    requestTokens,
  }
  const dropRows = (): void => {
    streamDirty = false
    rowsByAgentId.clear()
    syncedSubByAgentId.clear()
    syncedDurationSecByAgentId.clear()
  }
  const reset = (): void => {
    live = false
    tokenBackfill.clear()
    startedRuns.clear()
    dropRows(); cardedIds.clear(); workflowMembers.clear(); pendingTaskDescriptions.length = 0; evictedDescriptionCount = 0; agentMessages.length = 0; store.reset(); getState().subagents = []; getState().subagentCost = []
  }
  return { store, control, pendingTaskDescriptions, agentMessages, onSessionEvent, onStreamFrame, onParentEvent, bootstrapFromLog, onStart, onEnd, syncNow, flush, dropRows, reset, submitPrompt, applyTokenTotals, syncTokenBaseline }
}
