/**
 * Agent-team channel layer regression: the unified agent-message domain and
 * both backends' message capabilities, over pure helpers, the DSH subagent
 * projection, the Claude translator and the channel core. No UI components,
 * no live backend.
 *
 *  A. the neutral fold and vocabulary helpers (agent/messages.ts): state
 *     monotonicity, the DSH relay source shape (a plain user text is never
 *     guessed into a relay), the stable prompt-failure mapping;
 *  B. the DSH subagent projection: durable AgentMessageSource relays fold
 *     into views (parent-directed and child-directed), the direct
 *     continuable prompt submit (receipt → queued; RemoteError codes →
 *     stable reasons; one-shot fail-closed; service absent = no capability),
 *     listChildren roster filtering (continuable only), reset clears;
 *  C. the Claude SendMessage observation: input parsing (no recipient or no
 *     body = no message), a call is only ever issued, result states
 *     (explicit error → refused, structured field → its state, bare success
 *     / unknown shape → unknown), main lane and subagent lane through the
 *     real translator;
 *  D. the channel core over bare sessions: the parent-mediated control is
 *     composed only when the session declares the capability (absence = no
 *     member, no UI), the submit envelope rides the ordinary FIFO as a
 *     fixed followup and reports issued, listTargets mirrors the roster;
 *  E. the Claude session end to end over the fake SDK: SendMessage tool
 *     traffic folds into the session's own message capability.
 *
 * Run: node --import tsx/esm scripts/verify-agent-team-channel.ts
 */
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { AgentEvent } from '../src/agent/events.js'
import type { AgentSession } from '../src/agent/session.js'

const home = mkdtempSync(join(tmpdir(), 'dsh-tui-agent-team-channel-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.FORCE_COLOR = '3'

const [
  { setLang, t },
  { foldAgentMessage, agentRelaySourceOf, agentMessageTextOf, agentMessageFailureOf, MAX_AGENT_MESSAGES },
  { createSubagentProjection },
  { parseSendMessageInput, sendMessageCallView, sendMessageResultState },
  { createClaudeTranslator },
  { openClaudeSession },
  { createChannel },
  { cordisChannelHost },
  { createCoreChannel },
  { createChannelOwner },
  { mountChannelUi },
  fakes,
] = await Promise.all([
  import('../src/i18n.js'),
  import('../src/agent/messages.js'),
  import('../src/dsh-adapter/channel/subagent-projection.js'),
  import('../src/backends/claude/send-message.js'),
  import('../src/backends/claude/translate.js'),
  import('../src/backends/claude/session.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/dsh-adapter/channel/cordis-host.js'),
  import('../src/dsh-adapter/channel/core/compose.js'),
  import('../src/dsh-adapter/channel/owner.js'),
  import('../src/dsh-adapter/channel-ui.js'),
  import('./lib/claude-fake-sdk.js'),
])

setLang('en')
let passed = 0
const check = (label: string, ok: boolean, detail?: unknown): void => {
  assert.ok(ok, detail === undefined ? label : `${label}: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
  passed += 1
  console.log(`PASS ${label}`)
}
const settled = async (probe: () => boolean, attempts = 50): Promise<boolean> => {
  for (let i = 0; i < attempts; i++) {
    if (probe()) return true
    await new Promise(resolve => setImmediate(resolve))
  }
  return probe()
}
const flush = (): Promise<void> => new Promise(resolve => setImmediate(resolve))

// ── Section A: the neutral fold and vocabulary helpers ────────────────────
{
  const views: import('../src/adapter/ports/channel-view.js').AgentMessageView[] = []
  foldAgentMessage(views, { messageId: 'call-1', via: 'parent-mediated', text: 'ship it', state: 'issued', observedAt: 1 })
  check('A1 a new observation appends one view', views.length === 1 && views[0]!.messageId === 'call-1' && views[0]!.state === 'issued')
  foldAgentMessage(views, { messageId: 'call-1', via: 'parent-mediated', text: '', state: 'unknown', observedAt: 2 })
  check('A2 the settlement updates the SAME row (no text, no regression)', views.length === 1 && views[0]!.state === 'unknown' && views[0]!.text === 'ship it' && views[0]!.observedAt === 2)
  foldAgentMessage(views, { messageId: 'call-1', via: 'parent-mediated', text: '', state: 'delivered', observedAt: 3 })
  check('A3 unknown stays terminal (a later delivered is dropped)', views[0]!.state === 'unknown')
  foldAgentMessage(views, { messageId: 'm2', via: 'direct-continuable', text: 'later', state: 'queued', observedAt: 4 })
  foldAgentMessage(views, { messageId: 'm2', via: 'direct-continuable', text: '', state: 'issued', observedAt: 5 })
  check('A4 queued never regresses to issued', views[1]!.state === 'queued')
  foldAgentMessage(views, { messageId: 'm2', via: 'direct-continuable', text: '', state: 'delivered', observedAt: 6 })
  check('A5 queued advances to an explicit delivered', views[1]!.state === 'delivered')
  const bounded: import('../src/adapter/ports/channel-view.js').AgentMessageView[] = []
  for (let i = 0; i < MAX_AGENT_MESSAGES + 25; i++) bounded.push({ messageId: `m${i}`, via: 'agent-relay', text: '', state: 'queued', observedAt: i })
  const copy = [...bounded]
  foldAgentMessage(copy, { messageId: 'fresh', via: 'agent-relay', text: '', state: 'queued', observedAt: 0 })
  check('A6 the store stays bounded, newest kept', copy.length === MAX_AGENT_MESSAGES && copy[copy.length - 1]!.messageId === 'fresh')

  check('A7 a relay source is recognized exactly', agentRelaySourceOf({ kind: 'agent-message', form: 'relay', senderSessionId: 'child-9' })?.senderSessionId === 'child-9')
  check('A8 a plain user source is not a relay', agentRelaySourceOf({ kind: 'user' }) === undefined)
  check('A9 agent-message without relay form is not a relay', agentRelaySourceOf({ kind: 'agent-message', form: 'recall', senderSessionId: 'x' }) === undefined)
  check('A10 the settlement notice is not a relay', agentRelaySourceOf({ kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'x' }) === undefined)
  check('A11 non-object and senderless shapes are not relays', agentRelaySourceOf(undefined) === undefined && agentRelaySourceOf({ kind: 'agent-message', form: 'relay' }) === undefined)
  check('A12 text blocks join and trim', agentMessageTextOf([{ type: 'text', text: ' a ' }, { type: 'image', mediaType: 'image/png', data: '' }, { type: 'text', text: 'b' }]) === 'a b')
  check('A13 non-array content reads empty', agentMessageTextOf(undefined) === '' && agentMessageTextOf('nope') === '')

  const coded = (code: string) => Object.assign(new Error('remote said no'), { code })
  check('A14 the continuation error codes map stably',
    agentMessageFailureOf(coded('subagent/not-resumable')).reason === 'not-resumable'
    && agentMessageFailureOf(coded('subagent/unauthorized')).reason === 'unauthorized'
    && agentMessageFailureOf(coded('subagent/delivery-unavailable')).reason === 'delivery-unavailable'
    && agentMessageFailureOf(coded('subagent/parent-unavailable')).reason === 'parent-unavailable'
    && agentMessageFailureOf(coded('gateway/cancelled')).reason === 'cancelled')
  const aborted = new Error('The operation was aborted')
  aborted.name = 'AbortError'
  check('A15 caller cancellation maps to cancelled', agentMessageFailureOf(aborted).reason === 'cancelled')
  check('A16 anything else is a plain failure with safe text', agentMessageFailureOf(new Error('boom')).reason === 'failed' && agentMessageFailureOf(new Error('boom')).message === 'boom')
}

// ── Section B: the DSH subagent projection ────────────────────────────────
{
  const stateStub = { rows: [], subagents: [] as unknown[], subagentCost: [], agentBindingGeneration: 1, emitCount: 0, emit() { this.emitCount += 1 }, emitStream() {} }
  const parentSession = { id: 'sess-parent-1' }
  const agent = { id: 'ag-1', status: 'idle', session: parentSession }
  const childSession = { id: 'sess-child-1' }
  const recordedRequests: unknown[] = []
  let failCode: string | undefined
  const service = {
    prompt: async (request: unknown) => {
      recordedRequests.push(request)
      if (failCode !== undefined) {
        const error = new Error('remote')
        ;(error as { code?: string }).code = failCode
        throw error
      }
      return { messageId: 'msg-77' }
    },
    listChildren: async () => [
      { id: 'child-cont', createdAt: 1, mode: 'continuable', label: 'Scanner' },
      { id: 'child-shot', createdAt: 2, mode: 'one-shot', label: 'Burner' },
      { id: 'child-unk', createdAt: 3, mode: 'unknown' },
    ],
  }
  const projection = createSubagentProjection(() => stateStub as never, {
    rowIds: { value: 0 },
    agent: () => agent as never,
    subagents: () => service,
    lookupChild: () => undefined,
  })
  const control = projection.control
  check('B0 the control exposes the direct continuable capability', control.message !== undefined && control.message.via === 'direct-continuable' && control.message.steer === true)

  // A relay into the parent: durable user/message with AgentMessageSource.
  projection.onSessionEvent(parentSession, { type: 'user/message', seq: 11, time: 111, data: { id: 'relay-1', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sess-child-1' }, content: [{ type: 'text', text: 'scan finished' }] } })
  let messages = control.message!.messages()
  check('B1 a durable relay folds into a queued child→parent view',
    messages.length === 1 && messages[0]!.messageId === 'relay-1' && messages[0]!.from === 'sess-child-1' && messages[0]!.to === 'sess-parent-1'
    && messages[0]!.via === 'agent-relay' && messages[0]!.state === 'queued' && messages[0]!.text === 'scan finished' && messages[0]!.sourceRef === 'seq:11' && messages[0]!.parentSessionId === 'sess-parent-1',
    messages)

  // Plain user text, injected context and settlement notices are not relays.
  projection.onSessionEvent(parentSession, { type: 'user/message', seq: 12, time: 112, data: { id: 'plain-1', source: { kind: 'user' }, content: [{ type: 'text', text: 'just typing' }] } })
  projection.onSessionEvent(parentSession, { type: 'user/message', seq: 13, time: 113, data: { id: 'inj-1', source: { kind: 'some-plugin' }, content: [{ type: 'text', text: 'injected' }] } })
  projection.onSessionEvent(parentSession, { type: 'user/message', seq: 14, time: 114, data: { id: 'settle-1', source: { kind: 'subagent-settled', form: 'notice', summary: 'done', senderSessionId: 'sess-child-1' }, content: [] } })
  check('B2 ordinary user text is never guessed into a relay', control.message!.messages().length === 1)

  // A relay into a tracked child.
  projection.store.onSpawned('child-1', 'subagent')
  projection.store.linkSession('child-1', childSession)
  projection.onSessionEvent(childSession, { type: 'user/message', seq: 21, time: 121, data: { id: 'relay-2', source: { kind: 'agent-message', form: 'relay', senderSessionId: 'sess-parent-1' }, content: [{ type: 'text', text: 'please continue' }] } })
  messages = control.message!.messages()
  check('B3 a relay into a tracked child folds parent→child', messages.length === 2 && messages[1]!.to === 'child-1' && messages[1]!.from === 'sess-parent-1', messages)

  // The direct prompt submit.
  let result = await control.message!.submit({ targetId: 'child-cont', text: '  focus on tests  ', delivery: 'queue' })
  check('B4 a prompt receipt resolves queued with the durable message id',
    result.ok === true && result.state === 'queued' && result.messageId === 'msg-77' && typeof result.intentId === 'string' && result.intentId.startsWith('tui-'),
    result)
  const request = recordedRequests[recordedRequests.length - 1] as { requestId: string; parentSessionId: string; childSessionId: string; mode: string; delivery: string; content: { type: string; text: string }[] }
  check('B5 the request goes through the control plane verbatim (trimmed, exact parent)',
    request.parentSessionId === 'sess-parent-1' && request.childSessionId === 'child-cont' && request.mode === 'continuable' && request.delivery === 'queue' && request.content.length === 1 && request.content[0]!.text === 'focus on tests',
    request)
  messages = control.message!.messages()
  check('B6 the receipt folds as a user→child queued view', messages.length === 3 && messages[2]!.from === 'user' && messages[2]!.to === 'child-cont' && messages[2]!.via === 'direct-continuable' && messages[2]!.intentId === request.requestId, messages)

  for (const [code, reason] of [['subagent/not-resumable', 'not-resumable'], ['subagent/unauthorized', 'unauthorized'], ['subagent/delivery-unavailable', 'delivery-unavailable'], ['subagent/parent-unavailable', 'parent-unavailable'], ['gateway/cancelled', 'cancelled']] as const) {
    failCode = code
    result = await control.message!.submit({ targetId: 'child-cont', text: 'x', delivery: 'steer' })
    check(`B7 ${code} maps to ${reason}`, result.ok === false && result.reason === reason, result)
  }
  failCode = undefined

  result = await control.message!.submit({ targetId: 'unknown-child', text: 'y', delivery: 'queue' })
  check('B8 an unknown child still reaches the service (its authority decides)', result.ok === true, result)
  projection.store.onDiscovered('child-shot', { mode: 'one-shot' })
  result = await control.message!.submit({ targetId: 'child-shot', text: 'z', delivery: 'queue' })
  check('B9 a known one-shot child fails closed client-side', result.ok === false && result.reason === 'not-resumable', result)
  result = await control.message!.submit({ targetId: 'child-cont', text: '   ', delivery: 'queue' })
  check('B10 empty text refuses locally', result.ok === false && result.reason === 'failed', result)

  const targets = await control.message!.listTargets()
  check('B11 the roster lists continuable children only', targets.length === 1 && targets[0]!.agentId === 'child-cont' && targets[0]!.sessionId === 'child-cont' && targets[0]!.label === 'Scanner' && targets[0]!.mode === 'continuable', targets)

  let runtime: { prompt?: typeof service.prompt } | undefined = { prompt: service.prompt }
  const bare = createSubagentProjection(() => stateStub as never, {
    rowIds: { value: 0 }, agent: () => agent as never, subagents: () => runtime, lookupChild: () => undefined,
    readChildTranscript: async () => null,
  })
  const retained = bare.control.message!
  runtime = {}
  check('B12a no prompt method hides the composer but keeps the transcript', bare.control.message === undefined && bare.control.history !== undefined)
  runtime = undefined
  const bareResult = await retained.submit({ targetId: 'child-cont', text: 'x', delivery: 'queue' })
  check('B12 no continuation service = no capability (unavailable)', bare.control.message === undefined && !bareResult.ok && bareResult.reason === 'unavailable', bareResult)
  let rosterFailed = false
  await retained.listTargets().catch(() => { rosterFailed = true })
  check('B13 a missing roster read rejects instead of answering empty', rosterFailed)

  const previous = control.message!
  const requestCount = recordedRequests.length
  projection.park(agent as never)
  projection.reset()
  const stale = await previous.submit({ targetId: 'child-cont', text: 'old parent', delivery: 'queue' })
  check('B14a a retained direct control cannot submit through the replacement projection',
    !stale.ok && stale.reason === 'parent-unavailable' && recordedRequests.length === requestCount, stale)
  check('B14 reset clears the observed messages', control.message!.messages().length === 0)
  stateStub.agentBindingGeneration += 1
  projection.restore(agent as never)
  const restored = await previous.submit({ targetId: 'child-cont', text: 'stale after restore', delivery: 'queue' })
  check('B14b restoring the same projection does not reactivate an old sender',
    !restored.ok && restored.reason === 'parent-unavailable' && recordedRequests.length === requestCount, restored)
  check('B14c the restored projection accepts a fresh sender',
    (await control.message!.submit({ targetId: 'child-cont', text: 'fresh after restore', delivery: 'queue' })).ok)

  // rc.2 host: the service no longer serves listChildren; the recursive
  // listDescendants roster stands in (probed by shape, not by version). The
  // parent's direct children are its parentId-matching rows; diagnostics and
  // deeper rows are not addressable members.
  const rc2State = { rows: [], subagents: [] as unknown[], subagentCost: [], emit() {}, emitStream() {} }
  const rc2 = createSubagentProjection(() => rc2State as never, {
    rowIds: { value: 0 },
    agent: () => agent as never,
    subagents: () => ({
      prompt: service.prompt,
      listDescendants: async () => [
        { kind: 'child', id: 'child-cont', parentId: 'sess-parent-1', depth: 1, activity: 'running', mode: 'continuable', label: 'Scanner', name: 'scanner', path: 'scanner' },
        { kind: 'child', id: 'child-shot', parentId: 'sess-parent-1', depth: 1, activity: 'inactive', mode: 'one-shot', label: 'Burner', name: 'burner', path: 'burner' },
        { kind: 'child', id: 'child-nested', parentId: 'child-cont', depth: 2, activity: 'inactive', mode: 'continuable', label: 'Nested', path: 'scanner/checker' },
        { kind: 'diagnostic', id: 'child-broken', parentId: 'sess-parent-1', depth: 1, reason: 'corrupt' },
      ],
    }),
    lookupChild: () => undefined,
  })
  const rc2Targets = await rc2.control.message!.listTargets()
  check('B15 an rc.2 roster lists direct continuable children with their path names',
    rc2Targets.length === 1 && rc2Targets[0]!.agentId === 'child-cont' && rc2Targets[0]!.sessionId === 'child-cont'
      && rc2Targets[0]!.name === 'scanner' && rc2Targets[0]!.label === 'Scanner' && rc2Targets[0]!.mode === 'continuable',
    rc2Targets)
  rc2.onParentEvent({
    type: 'subagent/catalog', seq: 9, time: 9,
    data: { version: 3, childId: 'child-cont', childCreatedAt: 9, mode: 'continuable', label: 'Scanner', name: 'reviewer/checker' },
  })
  check('B16 a v3 catalog folds its path name into the projection store',
    rc2.store.get('child-cont')?.name === 'reviewer/checker' && rc2.store.get('child-cont')?.description === 'Scanner',
    rc2.store.get('child-cont'))

  // A service that serves neither roster method must reject, never answer an
  // empty roster (a failed read is not "no members").
  const noRoster = createSubagentProjection(() => ({ rows: [], subagents: [], subagentCost: [], emit() {}, emitStream() {} }) as never, {
    rowIds: { value: 0 },
    agent: () => agent as never,
    subagents: () => ({ prompt: service.prompt }),
    lookupChild: () => undefined,
  })
  let rosterUnavailable = false
  await noRoster.control.message!.listTargets().catch(() => { rosterUnavailable = true })
  check('B17 a service without either roster method rejects instead of answering empty', rosterUnavailable)
}

// ── Section C: the Claude SendMessage observation ─────────────────────────
{
  check('C1 the tool input parses with either body field', parseSendMessageInput({ to: 'helper', message: 'hi' })?.text === 'hi' && parseSendMessageInput({ to: 'helper', text: 'ho' })?.text === 'ho')
  check('C2 an unaddressable or empty input is not a fact', parseSendMessageInput({ message: 'hi' }) === undefined && parseSendMessageInput({ to: 'helper', message: '' }) === undefined && parseSendMessageInput('nope') === undefined)

  const callMain = sendMessageCallView({ callId: 'call-9', observedAt: 5, input: { to: 'helper', text: 'hi' } })
  check('C3 a parent-lane call observes as issued with no sender id', callMain.messageId === 'call-9' && callMain.from === undefined && callMain.to === 'helper' && callMain.state === 'issued' && callMain.sourceRef === 'call-9' && callMain.via === 'parent-mediated')
  const callLane = sendMessageCallView({ callId: 'call-10', lane: 'toolu_parent', observedAt: 6, input: { to: 'peer', text: 'yo' } })
  check('C4 a subagent-lane call names the lane as sender', callLane.from === 'toolu_parent' && callLane.to === 'peer')

  check('C5 an explicit error result is a refusal', sendMessageResultState({ isError: true, structured: undefined }) === 'refused')
  check('C6 a structured delivery field marks exactly its state', sendMessageResultState({ isError: false, structured: { delivery: 'delivered' } }) === 'delivered' && sendMessageResultState({ isError: false, structured: { status: 'held' } }) === 'held')
  check('C7 a bare success or unknown shape is unknown — never a guessed delivery',
    sendMessageResultState({ isError: false, structured: undefined }) === 'unknown'
    && sendMessageResultState({ isError: false, structured: { ok: true } }) === 'unknown'
    && sendMessageResultState({ isError: false, structured: { delivery: 'queued' } }) === 'unknown')

  const translator = createClaudeTranslator({ cwd: '/fixture', userRows: 'lifecycle', debug: () => undefined })
  const callEvents = translator.translate({ type: 'assistant', message: { id: 'msg_a', model: 'claude', content: [{ type: 'tool_use', id: 'call-77', name: 'SendMessage', input: { to: 'helper', message: 'relay me' } }] } })
  const observed = callEvents.filter(event => event.type === 'agent.message')
  check('C8 the real translator observes the parent SendMessage call as issued', observed.length === 1 && observed[0]!.message.state === 'issued' && observed[0]!.message.messageId === 'call-77', callEvents.map(e => e.type))
  const resultEvents = translator.translate({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-77', content: 'sent' }] } })
  const settledView = resultEvents.filter(event => event.type === 'agent.message')
  check('C9 the bare-success result settles unknown', settledView.length === 1 && settledView[0]!.message.state === 'unknown', resultEvents.map(e => e.type))

  const laneTranslator = createClaudeTranslator({ cwd: '/fixture', userRows: 'lifecycle', debug: () => undefined })
  const laneCall = laneTranslator.translate({ type: 'assistant', parent_tool_use_id: 'toolu_parent', message: { id: 'msg_l', content: [{ type: 'tool_use', id: 'call-88', name: 'SendMessage', input: { to: 'peer', message: 'child to child' } }] } })
  check('C10 a subagent lane observes with the lane as sender', laneCall.some(event => event.type === 'agent.message' && event.message.messageId === 'call-88' && event.message.from === 'toolu_parent' && event.message.to === 'peer'), laneCall.map(e => e.type))
}

// ── Section D: the channel core over bare sessions ────────────────────────
{
  const ctx = { on: () => () => undefined, get: () => undefined, logger: { warn: () => undefined } } as never
  const launchOptions = { model: 'deepseek-chat', cwd: '/tmp', provider: 'deepseek', activity: false }
  const makeSession = (withCapability: boolean, sessionId = 'cs1') => {
    const state = {
      accepted: true as boolean | Promise<boolean>,
      dropped: true,
      cancels: [] as string[],
      submits: [] as { text: string; placement: string; blocks: readonly unknown[] }[],
      listeners: new Set<Parameters<AgentSession['subscribe']>[0]>(),
    }
    const session: AgentSession = {
      ref: { backendId: 'claude', sessionId },
      cwd: '/tmp',
      status: 'running' as const,
      capabilities: {
        native: {},
        ...(withCapability ? { subagents: {
          interrupt: async () => true, messaging: 'parent-mediated' as const,
          history: async () => ({ events: [], uuids: [], skippedFromStart: 0, hasOlder: false, parentAgentId: null }),
        } } : {}),
      },
      history: async () => [],
      subscribe(listener) {
        state.listeners.add(listener)
        return () => { state.listeners.delete(listener) }
      },
      async submit(input, placement) {
        assert.ok(input.blocks)
        state.submits.push({ text: input.text, placement, blocks: input.blocks })
        const accepted = await state.accepted
        return { accepted, ...(!accepted && state.dropped ? { dropped: true } : {}) }
      },

      async cancel(cause) {
        state.cancels.push(cause)
        return { stillQueued: [], outcome: 'confirmed' as const }
      },
      dispose: async () => {},
    }
    const push = (event: AgentEvent): void => {
      for (const listener of [...state.listeners]) listener([event], { replay: false, wake: 'sync' })
    }
    return { session, state, push }
  }

  // Without the capability: no message member at all (the composer hides).
  const bare = makeSession(false)
  const bareChannel = createChannel(ctx, bare.session, launchOptions)
  const bareMount = mountChannelUi(ctx, bareChannel, undefined, 'new')
  check('D0 no session capability = no message control', bareChannel.subagentControl.message === undefined && bareMount.channel.subagentControl.message === undefined)
  bareMount.dispose()

  // With it: the parent-mediated control over the ordinary submit pipeline.
  const med = makeSession(true, 'cs-parent')
  const replacement = makeSession(true, 'cs-replacement')
  const channel = createChannel(ctx, med.session, {
    ...launchOptions, openSession: async target => target.kind === 'resume' ? med.session : replacement.session,
    sessionCatalog: { list: async () => [] },
  })
  const mount = mountChannelUi(ctx, channel, undefined, 'new')
  const { message, history } = mount.channel.subagentControl
  check('D1a history remains available alongside messaging', (await history?.('toolu_1'))?.events.length === 0)
  check('D1 the parent-mediated control is composed', message !== undefined && message.via === 'parent-mediated' && message.steer === false)
  med.push({ type: 'agent.message', message: { messageId: 'obs-1', via: 'parent-mediated', text: 'seen', state: 'issued', observedAt: 9 } })
  check('D2 agent.message folds into channel activity', message!.messages().length === 1 && message!.messages()[0]!.messageId === 'obs-1')

  med.push({ type: 'subagent.start', agentId: 'toolu_1', description: 'Scan the repo', background: false, time: 1 })
  const targets = await message!.listTargets()
  check('D3 listTargets mirrors the live roster', targets.length === 1 && targets[0]!.agentId === 'toolu_1' && targets[0]!.label === 'Scan the repo' && targets[0]!.status === 'running', targets)

  channel.attachContext({ source: 'panel', sourceId: 'job-1', title: 'Job', content: 'parent draft only' })
  const submitted = await message!.submit({ targetId: 'toolu_1', targetName: 'Scan the repo', text: 'focus on tests', delivery: 'steer' })
  check('D4 the submit reports issued with a local intent id', submitted.ok === true && submitted.state === 'issued' && typeof submitted.intentId === 'string', submitted)
  check('D5 the envelope rode the ordinary FIFO as a FIXED followup', await settled(() => med.state.submits.length === 1) && med.state.submits[0]!.placement === 'followup', med.state.submits)
  check('D6 the envelope addresses the target and carries the text verbatim',
    med.state.submits[0]!.text.includes('Scan the repo') && med.state.submits[0]!.text.includes('toolu_1') && med.state.submits[0]!.text.includes('focus on tests'),
    med.state.submits[0]?.text)
  check('D6a the parent relay never takes the chat draft context',
    med.state.submits[0]!.blocks.length === 1 && channel.attachedContexts.length === 1, med.state.submits[0]!.blocks)
  const noName = await message!.submit({ targetId: 'toolu_2', text: 'ping', delivery: 'queue' })
  check('D7 a missing name falls back to the stable id', noName.ok === true && (await settled(() => med.state.submits.length === 2)) && med.state.submits[1]!.text.includes('toolu_2'))
  const empty = await message!.submit({ targetId: 'toolu_1', text: '  ', delivery: 'queue' })
  check('D8 empty text refuses without dispatching', empty.ok === false && empty.reason === 'failed' && med.state.submits.length === 2)
  med.state.accepted = false
  const refused = await message!.submit({ targetId: 'toolu_1', text: 'keep my draft', delivery: 'queue' })
  check('D9 a refused relay does not report issued', !refused.ok && refused.reason === 'failed' && med.state.submits.length === 3, refused)
  check('D9a a dropped relay stays with the child draft, not also in the parent dock',
    !channel.pending.some(item => item.text.includes('keep my draft'))
    && channel.notifications.some(note => note.text === t('input-not-accepted')), channel.pending)
  med.state.accepted = true
  channel.submit('chat draft')
  check('D10 only the next chat submission takes the staged context', await settled(() =>
    channel.attachedContexts.length === 0 && JSON.stringify(med.state.submits[3]?.blocks ?? []).includes('parent draft only')))
  channel.attachContext({ source: 'panel', sourceId: 'job-2', title: 'Job', content: 'next parent draft' })
  const queued = channel.pending.map(item => ({ pendingId: item.id, text: item.text }))
  channel.interruptAndDeliver([...queued, 'next chat input'])
  check('D11 Ctrl+Enter keeps the accepted relay queue intact and sends only the new parent draft', await settled(() =>
    med.state.submits.at(-1)?.text === 'next chat input') && med.state.cancels[0] === 'user'
    && med.state.submits.length === 5 && JSON.stringify(med.state.submits[4]?.blocks).includes('next parent draft'), med.state.submits.slice(4))
  // Once accepted, the child no longer has the draft. A later drop and a
  // refused dock retry must both preserve the one remaining copy.
  const issued = channel.pending.find(item => item.text.endsWith('ping'))!
  med.push({ type: 'pending.changed', items: [], dropped: [issued.id] })
  channel.attachContext({ source: 'panel', sourceId: 'job-3', title: 'Job', content: 'unsent chat context' })
  med.state.accepted = false
  check('D12 a dropped, previously issued relay survives a refused dock retry',
    channel.deliverDocked() === 1 && await settled(() => channel.pending.some(item =>
      item.id !== issued.id && item.text === issued.text && item.docked && item.orphaned))
    && med.state.submits[5]?.blocks.length === 1 && channel.attachedContexts.length === 1, channel.pending)
  // A projected message control can outlive a session adoption. It must not
  // use the old child target to relay into the replacement parent session.
  check('D13 /new replaces the parent session', await channel.newSession() === true && channel.sessionRef.sessionId === 'cs-replacement')
  const stale = await message!.submit({ targetId: 'toolu_1', targetName: 'Scan the repo', text: 'stale relay', delivery: 'queue' })
  check('D14 a retained message control refuses after parent adoption', !stale.ok && stale.reason === 'parent-unavailable', stale)
  check('D15 a stale control does not submit to the replacement parent', replacement.state.submits.length === 0, replacement.state.submits)
  // Explicit dock sends and Ctrl+Enter can both sweep held input from the
  // previous parent. Keep the addressed envelope editable, not retargeted.
  const held = channel.pending.find(item => item.text === issued.text)!
  channel.holdInputs(['ordinary held draft'])
  const sent = channel.deliverDocked()
  await settled(() => replacement.state.submits.some(item => item.text === 'ordinary held draft'))
  check('D16 only ordinary held input travels to the new session', sent === 1
    && replacement.state.submits.length === 1 && replacement.state.submits[0]!.text === 'ordinary held draft', replacement.state.submits)
  channel.interruptAndDeliver(['interrupting draft'])
  check('D17 an interrupt leaves the old relay available for editing', await settled(() =>
    replacement.state.submits[1]?.text === 'interrupting draft') && channel.removePending(held.id), replacement.state.submits)
  const fresh = await mount.channel.subagentControl.message!.submit({ targetId: 'toolu_2', text: 'fresh relay', delivery: 'queue' })
  check('D18 the replacement control can still relay', fresh.ok && replacement.state.submits.length === 3
    && replacement.state.submits[2]!.text.includes('fresh relay'), replacement.state.submits)
  assert.ok((await channel.resumeTo('cs-parent')).ok)
  const before = med.state.submits.length
  const rebound = await message!.submit({ targetId: 'toolu_1', text: 'stale after resume', delivery: 'queue' })
  check('D18a resuming the same session object does not reactivate an old relay control',
    !rebound.ok && rebound.reason === 'parent-unavailable' && med.state.submits.length === before, rebound)
  med.state.accepted = true
  check('D18b the resumed session accepts a fresh relay control',
    (await mount.channel.subagentControl.message!.submit({ targetId: 'toolu_1', text: 'fresh after resume', delivery: 'queue' })).ok
    && med.state.submits.length === before + 1)
  mount.dispose()

  // Ctrl+Enter snapshots the parent queue while the child's first relay
  // may still be waiting for its admission verdict.
  for (const accepted of [false, true]) {
    const slow = makeSession(true)
    const verdict = Promise.withResolvers<boolean>()
    slow.state.accepted = verdict.promise
    const parent = createChannel(ctx, slow.session, launchOptions)
    const mounted = mountChannelUi(ctx, parent, undefined, 'new')
    const sending = mounted.channel.subagentControl.message!.submit({ targetId: 'child', text: 'in flight', delivery: 'queue' })
    assert.ok(await settled(() => slow.state.submits.length === 1))
    const [row] = parent.pending
    assert.ok(row)
    const count = parent.interruptAndDeliver([{ pendingId: row.id, text: row.text }, 'parent draft'])
    slow.state.accepted = true
    verdict.resolve(accepted)
    const result = await sending
    parent.submit('after verdict')
    assert.ok(await settled(() => slow.state.submits.at(-1)?.text === 'after verdict'))
    check(`D19 Ctrl+Enter cannot duplicate or lose a relay awaiting admission (accepted=${accepted})`,
      result.ok === accepted && slow.state.submits.filter(item => item.text === row.text).length === 1
      && parent.pending.filter(item => item.text === row.text).length === Number(accepted), slow.state.submits)
    check(`D20 the interrupt keeps the parent draft until admission settles (accepted=${accepted})`,
      count === 0 && !parent.cancelPending && slow.state.submits.length === 2)
    check(`D21 the parent can interrupt after admission settles (accepted=${accepted})`, parent.interruptAndDeliver(['parent draft']) === 1
      && await settled(() => slow.state.submits.at(-1)?.text === 'parent draft'))
    mounted.dispose()
  }

  const docking = makeSession(true)
  const admission = Promise.withResolvers<boolean>()
  docking.state.accepted = admission.promise
  const dock = createChannel(ctx, docking.session, launchOptions)
  const sending = dock.subagentControl.message!.submit({ targetId: 'child', text: 'dock me', delivery: 'queue' })
  assert.ok(await settled(() => docking.state.submits.length === 1))
  const id = dock.pending[0]!.id
  dock.interruptAndDock()
  await flush()
  check('D22 a confirmed interrupt cannot give the parent a second copy before relay admission',
    dock.deliverDocked() === 0 && !dock.removePending(id) && !dock.swapDockedForDraft(id, { text: 'other' }))
  admission.resolve(true)
  check('D23 an interrupt before backend registration cannot offer a second send on acceptance',
    (await sending).ok && dock.pending[0]?.id === id && !dock.pending[0].docked && dock.deliverDocked() === 0)
  docking.push({ type: 'pending.changed', items: [], claimed: [id] })
  check('D24 the backend claim retires the only preview', dock.pending.length === 0 && docking.state.submits.length === 1)
  // A lost turn/start response is not proof that the parent never ran it.
  docking.state.accepted = false
  docking.state.dropped = false
  const uncertain = await dock.subagentControl.message!.submit({ targetId: 'child', text: 'unconfirmed', delivery: 'queue' })
  check('D25 a negative result without a known drop is not a definite refusal',
    !uncertain.ok && uncertain.reason === 'unconfirmed' && dock.pending.length === 0, uncertain)
  docking.state.accepted = true
  dock.submit('ordinary input')
  assert.ok((await dock.subagentControl.message!.submit({ targetId: 'child', text: 'retry', delivery: 'queue' })).ok)
  docking.push({ type: 'pending.changed', items: [], dropped: [dock.pending[1]!.id] })
  const retry = Promise.withResolvers<boolean>()
  docking.state.accepted = retry.promise
  assert.equal(dock.deliverDocked(), 1)
  assert.ok(await settled(() => dock.pending.length === 2))
  const count = dock.interruptAndDock()
  retry.resolve(true)
  await flush()
  check('D26 an interrupt docks ordinary input but not a relay retry waiting for admission',
    count === 1 && dock.pending[0]?.docked && !dock.pending[1]?.docked && dock.pending[1]?.text.endsWith('retry'), dock.pending)
  dock.releaseContributions()

  const policy = makeSession(true)
  const host = cordisChannelHost(ctx)
  const policyInputs: unknown[] = []
  let decision: 'cancel' | 'handled' | undefined
  host.dispatchDecision = async (name, payload, normalize) => {
    if (name !== 'tui/input' || !decision) return undefined
    policyInputs.push(payload.text)
    if (payload.text === 'parent draft') return undefined
    return normalize({ [decision]: true }, assert.fail)
  }
  const parent = createCoreChannel(host, policy.session, launchOptions, createChannelOwner()).start()
  const relay = () => parent.subagentControl.message!.submit({ targetId: 'child', text: 'keep me', delivery: 'queue' })
  assert.ok((await relay()).ok)
  const original = parent.pending[0]!
  policy.push({ type: 'pending.changed', items: [], dropped: [original.id] })
  parent.attachContext({ source: 'panel', sourceId: 'job', title: 'Job', content: 'parent only' })
  decision = 'cancel'
  assert.equal(parent.deliverDocked(), 1)
  await flush()
  const heldRelay = () => parent.pending.filter(item => item.docked && item.orphaned && item.generated
    && item.relayGeneration === parent.agentBindingGeneration && item.text === original.text)
  check('D27 a policy veto restores the only editable relay without taking the parent context',
    heldRelay().length === 1 && policy.state.submits.length === 1 && parent.attachedContexts.length === 1, parent.pending)
  assert.deepEqual(policyInputs, [original.text])
  policyInputs.length = 0
  parent.interruptAndDeliver(['parent draft'])
  check('D28 a veto during Ctrl+Enter holds just the relay and still sends the parent draft once',
    await settled(() => policy.state.submits.length === 2) && policy.state.submits[1]?.text === 'parent draft'
    && JSON.stringify(policy.state.submits[1].blocks).includes('parent only') && heldRelay().length === 1, parent.pending)
  assert.deepEqual(policyInputs, [original.text, 'parent draft'])
  decision = 'handled'
  assert.equal(parent.deliverDocked(), 1)
  await flush()
  decision = 'cancel'
  check('D29 neither a handled retry nor a cancelled initial relay creates a dock copy',
    !(await relay()).ok && parent.pending.length === 1 && parent.pending[0]?.text === 'parent draft' && policy.state.submits.length === 2, parent.pending)
  parent.releaseContributions()
}

// ── Section E: the Claude session end to end over the fake SDK ────────────
{
  const { fakeClaudeSdk, claudeDeps, tick } = fakes
  const fake = fakeClaudeSdk(() => ({ capabilities: ['msg_lifecycle_v1'] }), { stopTask: () => undefined })
  const session = await openClaudeSession(claudeDeps(fake.sdk) as never)
  const ctx = { on: () => () => undefined, get: () => undefined, logger: { warn: () => undefined } } as never
  const channel = createChannel(ctx, session, { model: 'Claude Agent', provider: 'claude', cwd: '/fixture/project', activity: false, backendLabel: 'Claude Agent' })
  const query = fake.queries[0]!
  const message = channel.subagentControl.message
  check('E0 the claude channel serves the parent-mediated capability', message !== undefined && message!.via === 'parent-mediated' && message!.steer === false)
  check('E1 the channel activity fold starts empty', message!.messages().length === 0)

  query.emit({ type: 'assistant', message: { id: 'msg_e1', model: 'claude', content: [{ type: 'tool_use', id: 'call-e1', name: 'SendMessage', input: { to: 'helper', message: 'please scan' } }] } })
  await tick()
  await tick()
  let views = message!.messages()
  check('E2 the live SendMessage call folds into channel activity', views.length === 1 && views[0]!.messageId === 'call-e1' && views[0]!.state === 'issued' && views[0]!.to === 'helper' && views[0]!.via === 'parent-mediated', views)

  query.emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-e1', is_error: true, content: 'agent not found' }] } })
  await tick()
  await tick()
  views = message!.messages()
  check('E3 the errored result settles refused, same row', views.length === 1 && views[0]!.state === 'refused', views)

  query.emit({ type: 'assistant', message: { id: 'msg_e2', model: 'claude', content: [{ type: 'tool_use', id: 'call-e2', name: 'SendMessage', input: { to: 'other', message: 'second' } }] } })
  await tick()
  query.emit({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'call-e2', content: 'ok' }] }, tool_use_result: { delivery: 'delivered' } })
  await tick()
  await tick()
  views = message!.messages()
  check('E4 a structured delivery fact marks delivered (only then)', views.length === 2 && views[1]!.state === 'delivered', views)
  await session.dispose()
  void channel
}

await flush()
console.log(`ALL PASS (${passed} checks)`)
