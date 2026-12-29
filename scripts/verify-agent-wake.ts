/**
 * DSH `Agent.wake()` + PromptInput stopped-dock behavior (PR 5 / #2314).
 *
 * Runs against the real 0.4.0-rc.1 agent loop and JSONL-free in-memory
 * session layer:
 *  1. the session wrapper never wakes on `agent/status: 'idle'`: an external
 *     `cancel({ kind: 'user' }, { keepInbox: true })` leaves its queue parked
 *     until an explicit `wake()`;
 *  2. `dsh.cancel('user')` keeps this session's queued work and wakes it only
 *     when a running turn was interrupted with queued messages; the upstream
 *     `wakeRequested` latch resumes the queue in order (`running, idle,
 *     running, idle`) and each message runs once. Idle/maintenance phases with
 *     parked pending work (after an LLM error, an external keepInbox pause or
 *     channel.cancel()) never wake when cancel is called;
 *  3. negative regressions on the real loop: a `preStep` failure runs once (no
 *     idle-wake loop), cancelling a suspended `preStep` with no queued message
 *     does not replay the cancelled prompt, and an LLM error leaves a queued
 *     follow-up parked;
 *  4. the channel dock path (`pendingRetraction.interrupt` + dock delivery)
 *     withdraws its own ids first, so Esc parks the queue and empty-draft
 *     Enter delivers it exactly once through the real PromptInput + Channel;
 *  5. an old host / fake agent without `wake()` stays inert, and `wake()` is
 *     shape-probed only on the plain user-cancel path with queued work.
 *
 * Run: node --import tsx/esm scripts/verify-agent-wake.ts
 */
import './lib/fake-home.mjs'
process.env.DSH_TUI_LANG = 'en'
const [
  { Context },
  { default: AgentRegistry },
  { default: AgentLoop },
  { default: LlmRuntime, LlmAdapter, createUserMessage },
  { brandString },
  { default: SessionProjectionRegistry },
  { default: SystemPrompt },
  { default: ToolRuntime },
  NativeTools,
  { sessionLayer },
  { createDshSession },
  { createChannel },
  { settled, settle },
  React,
  { PassThrough, Writable },
  { render },
  { PromptInput },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-agent'),
  import('@deepseek-ai/dsh-agent-loop'),
  import('@deepseek-ai/dsh-llm'),
  import('@deepseek-ai/dsh-brand'),
  import('@deepseek-ai/dsh-session-projection'),
  import('@deepseek-ai/dsh-system-prompt'),
  import('@deepseek-ai/dsh-tools'),
  import('@deepseek-ai/dsh-tool-registry-native'),
  import('./lib/dsh-runtime.mjs'),
  import('../src/dsh-adapter/backend/session.js'),
  import('../src/dsh-adapter/channel.js'),
  import('./lib/term-test.mjs'),
  import('react'),
  import('node:stream'),
  import('../src/ui.js'),
  import('../src/components/PromptInput.js'),
])

let failures = 0
let checks = 0
function check(name: string, ok: boolean, detail = ''): void {
  checks += 1
  if (ok) console.log(`PASS ${name}`)
  else {
    failures += 1
    console.error(`FAIL ${name}${detail === '' ? '' : `\n     ${detail}`}`)
  }
}

function textResponse(text: string) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    ...Array.from(text, char => ({ type: 'text-delta', index: 0, text: char })),
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 10, outputTokens: text.length } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void
  const promise = new Promise<void>((done) => { resolve = done })
  return { promise, resolve }
}

type ScriptEntry = unknown[] | 'hang' | { readonly errorAfter: Promise<void> }

class MockAdapter extends LlmAdapter {
  requests: unknown[] = []
  constructor(private readonly script: ScriptEntry[]) { super() }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }
  override async *stream(options: { signal?: AbortSignal }) {
    this.requests.push(options)
    const entry = this.script.shift()
    if (entry === undefined) throw new Error('MockAdapter: script exhausted')
    if (entry === 'hang') {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: 'partial' }
      await new Promise<void>((_resolve, reject) => {
        if (options.signal?.aborted) { reject(new Error('aborted')); return }
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
      return
    }
    if (!Array.isArray(entry)) {
      await entry.errorAfter
      throw new Error('mock LLM failure 401')
    }
    for (const chunk of entry) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

async function setup(script: ScriptEntry[]) {
  const ctx = new Context()
  const adapter = new MockAdapter(script)
  for (const plugin of [LlmRuntime, ...sessionLayer(), SessionProjectionRegistry, SystemPrompt, ToolRuntime, NativeTools, AgentRegistry]) {
    await ctx.plugin(plugin as never)
  }
  await ctx.plugin(AgentLoop as never, {} as never)
  ctx.llm.registerAdapter(['mock'], adapter)
  return { ctx, adapter }
}

const userTexts = (agent: { session: { snapshotEvents(): readonly unknown[] } }): string[] =>
  agent.session.snapshotEvents()
    .filter((event): event is { type: 'user/message'; data: { content: readonly { type: string; text?: string }[] } } =>
      (event as { type?: string }).type === 'user/message')
    .flatMap(event => event.data.content)
    .flatMap(block => block.type === 'text' && block.text !== undefined ? [block.text] : [])

const messageOf = (text: string) => createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } })
const send = (agent: { followup(message: unknown): void }, text: string) => agent.followup(messageOf(text))
const nativeSubmit = (text: string) => {
  const native = messageOf(text)
  return { clientMessageId: native.id, text, native }
}

try {
  // Scenario 1: external keepInbox cancel leaves the inbox parked while idle;
  // only an explicit wake() resumes it (the wrapper must not wake on idle).
  {
    const { ctx, adapter } = await setup(['hang', textResponse('q1 reply')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-a'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    check('real 0.4.0 Agent exposes wake()', typeof (agent as { wake?: unknown }).wake === 'function')
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    try {
      send(agent, 'active')
      await settled(() => adapter.requests.length === 1)
      send(agent, 'Q1')
      agent.cancel({ kind: 'user' }, { keepInbox: true })
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      check('external keepInbox cancel stays idle-parked without an auto wake',
        agent.status === 'idle'
          && JSON.stringify(userTexts(agent)) === JSON.stringify(['active'])
          && agent.inbox.nextTurn.length === 1
          && adapter.requests.length === 1,
        JSON.stringify({ status: agent.status, texts: userTexts(agent), inbox: agent.inbox.nextTurn.length, requests: adapter.requests.length }))
      agent.wake()
      await settled(() => adapter.requests.length === 2 && agent.status === 'idle' && agent.inbox.nextTurn.length === 0)
      await agent.whenIdle()
      check('explicit wake() resumes the externally parked queue once',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active', 'Q1'])
          && agent.inbox.nextTurn.length === 0
          && adapter.requests.length === 2,
        JSON.stringify({ texts: userTexts(agent), inbox: agent.inbox.nextTurn.length, requests: adapter.requests.length }))
    } finally {
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 2: channel-level dock — withdraw own ids, abort, then send dock.
  {
    const { ctx, adapter } = await setup(['hang', textResponse('d1 reply')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-b'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    try {
      const active = nativeSubmit('active')
      await dsh.submit(active, 'followup')
      await settled(() => adapter.requests.length === 1)
      const q1 = nativeSubmit('Q1')
      const q2 = nativeSubmit('Q2')
      await dsh.submit(q1, 'followup')
      await dsh.submit(q2, 'followup')
      // Esc dock: withdraw the channel's own ids, then abort with keepInbox.
      const withdrawn = dsh.capabilities.pendingRetraction!.interrupt([q1.clientMessageId, q2.clientMessageId], { abortTurn: true })
      check('dock interrupt withdraws every requested id before cancelling',
        withdrawn.size === 2 && agent.inbox.nextTurn.length + agent.inbox.nextStep.length === 0,
        JSON.stringify({ withdrawn: [...withdrawn], inbox: agent.inbox.nextTurn.length + agent.inbox.nextStep.length }))
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      check('stopped dock keeps parked work without auto-replaying it',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active']) && adapter.requests.length === 1,
        JSON.stringify({ texts: userTexts(agent), requests: adapter.requests.length }))
      // Empty-draft Enter on the dock delivers the parked text as a followup.
      await dsh.submit(nativeSubmit('D1'), 'followup')
      await settled(() => adapter.requests.length === 2)
      await agent.whenIdle()
      check('empty-draft Enter resumes the parked dock as one followup turn',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active', 'D1']) && adapter.requests.length === 2,
        JSON.stringify({ texts: userTexts(agent), requests: adapter.requests.length }))
    } finally {
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 3: TUI plain user cancel (keepInbox) keeps the queue and the
  // latched wake resumes it as the next turn, in order, without a duplicate;
  // a downstream status listener sees idle before the resumed running turn.
  {
    const { ctx, adapter } = await setup(['hang', textResponse('q2 reply')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-c'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    const statusSeq: string[] = []
    const offStatus = ctx.on('agent/status' as never, (({ agent: subject, status }: { agent: unknown; status: string }) => {
      if (subject === agent) statusSeq.push(status)
    }) as never)
    try {
      await dsh.submit(nativeSubmit('active'), 'followup')
      await settled(() => adapter.requests.length === 1)
      const queued = nativeSubmit('Q2')
      await dsh.submit(queued, 'followup')
      check('queued follow-up sits in the inbox while the turn runs', agent.inbox.nextTurn.length === 1)
      const receipt = await dsh.cancel('user')
      check('plain user cancel reports the kept id', receipt.outcome === 'confirmed' && receipt.stillQueued.includes(queued.clientMessageId), JSON.stringify(receipt))
      await settled(() => adapter.requests.length === 2 && agent.inbox.nextTurn.length === 0 && agent.status === 'idle')
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      check('plain user cancel runs the queued follow-up once in order after idle',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active', 'Q2']) && adapter.requests.length === 2,
        JSON.stringify({ texts: userTexts(agent), requests: adapter.requests.length }))
      check('downstream agent/status observes ordered transitions across the wake latch',
        JSON.stringify(statusSeq) === JSON.stringify(['running', 'idle', 'running', 'idle']),
        JSON.stringify(statusSeq))
    } finally {
      offStatus()
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 4: a preStep failure runs exactly once and leaves the returned
  // claim parked idle — no idle-wake retry loop.
  {
    const { ctx, adapter } = await setup([textResponse('should not run')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-pre-error'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    let preStepCalls = 0
    const offPreStep = ctx.on('agent/pre-step' as never, (async () => {
      preStepCalls += 1
      if (preStepCalls === 1) throw new Error('preStep failure')
      // Bound a regression instead of spinning forever; the call count fails.
      return { kind: 'reject' }
    }) as never)
    try {
      await dsh.submit(nativeSubmit('pre-fail'), 'followup')
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      check('preStep failure runs once and leaves the returned prompt parked idle',
        preStepCalls === 1 && adapter.requests.length === 0 && agent.status === 'idle'
          && JSON.stringify(userTexts(agent)) === JSON.stringify([])
          && agent.inbox.nextTurn.length === 1,
        JSON.stringify({ preStepCalls, requests: adapter.requests.length, status: agent.status, texts: userTexts(agent), inbox: agent.inbox.nextTurn.length }))
    } finally {
      offPreStep()
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 5: cancelling a suspended preStep with no queued message must
  // not replay the cancelled prompt.
  {
    const { ctx, adapter } = await setup([textResponse('cancelled prompt should not run')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-pre-cancel'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    let preStepCalls = 0
    let releasePreStep: (() => void) | undefined
    const offPreStep = ctx.on('agent/pre-step' as never, (async (_payload: unknown, next: () => Promise<unknown>) => {
      preStepCalls += 1
      if (preStepCalls > 1) return { kind: 'reject' }
      await new Promise<void>(resolve => { releasePreStep = resolve })
      return next()
    }) as never)
    try {
      await dsh.submit(nativeSubmit('pre-cancel'), 'followup')
      await settled(() => releasePreStep !== undefined)
      await dsh.cancel('user')
      releasePreStep?.()
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      check('cancelling a suspended preStep with no queued message never replays the cancelled prompt',
        preStepCalls === 1 && adapter.requests.length === 0 && agent.status === 'idle'
          && JSON.stringify(userTexts(agent)) === JSON.stringify([])
          && agent.inbox.nextTurn.length === 1,
        JSON.stringify({ preStepCalls, requests: adapter.requests.length, status: agent.status, texts: userTexts(agent), inbox: agent.inbox.nextTurn.length }))
    } finally {
      releasePreStep?.()
      offPreStep()
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 6: an LLM error ends the turn without auto-sending the queued
  // follow-up; the failed inbox stays parked.
  {
    const gate = deferred()
    const { ctx, adapter } = await setup([{ errorAfter: gate.promise }, textResponse('Q2 should stay parked')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-llm-error'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    let wakeCalls = 0
    const originalWake = agent.wake.bind(agent)
    agent.wake = () => { wakeCalls += 1; originalWake() }
    try {
      await dsh.submit(nativeSubmit('active'), 'followup')
      await settled(() => adapter.requests.length === 1)
      await dsh.submit(nativeSubmit('Q2'), 'followup')
      check('queued follow-up waits in the inbox during the failing turn', agent.inbox.nextTurn.length === 1)
      gate.resolve()
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      check('LLM error leaves the queued follow-up parked instead of auto-continuing',
        adapter.requests.length === 1 && agent.status === 'idle'
          && JSON.stringify(userTexts(agent)) === JSON.stringify(['active'])
          && agent.inbox.nextTurn.length === 1 && wakeCalls === 0,
        JSON.stringify({ requests: adapter.requests.length, status: agent.status, texts: userTexts(agent), inbox: agent.inbox.nextTurn.length, wakeCalls }))
      // N1: an idle session with parked pending must not wake on cancel.
      const receipt = await dsh.cancel('user')
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      check('plain user cancel on an idle session with parked pending does not wake the queue',
        receipt.outcome === 'confirmed'
          && adapter.requests.length === 1 && agent.status === 'idle'
          && JSON.stringify(userTexts(agent)) === JSON.stringify(['active'])
          && agent.inbox.nextTurn.length === 1 && wakeCalls === 0,
        JSON.stringify({ receipt, requests: adapter.requests.length, status: agent.status, texts: userTexts(agent), inbox: agent.inbox.nextTurn.length, wakeCalls }))
    } finally {
      gate.resolve()
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 6b: channel.cancel() on an idle session with parked pending work
  // (submitted through the real Channel) must not wake the queue either.
  {
    const gate = deferred()
    const { ctx, adapter } = await setup([{ errorAfter: gate.promise }, textResponse('Q2 should stay parked')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-channel-idle'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const channel = createChannel(ctx, agent, { model: 'mock', provider: 'mock', cwd: '/tmp', activity: false, handle })
    let wakeCalls = 0
    const originalWake = agent.wake.bind(agent)
    agent.wake = () => { wakeCalls += 1; originalWake() }
    try {
      channel.submit('active')
      await settled(() => adapter.requests.length === 1)
      channel.submit('Q2')
      await new Promise(resolve => setImmediate(resolve))
      gate.resolve()
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      check('LLM error leaves channel-queued input parked idle',
        channel.working === false && adapter.requests.length === 1
          && agent.status === 'idle' && agent.inbox.nextTurn.length === 1 && wakeCalls === 0,
        JSON.stringify({ working: channel.working, requests: adapter.requests.length, status: agent.status, inbox: agent.inbox.nextTurn.length, wakeCalls }))
      channel.cancel()
      await new Promise(resolve => setImmediate(resolve))
      await agent.whenIdle()
      await new Promise(resolve => setImmediate(resolve))
      check('channel.cancel() on an idle session with parked pending does not wake the queue',
        adapter.requests.length === 1 && agent.status === 'idle'
          && agent.inbox.nextTurn.length === 1 && wakeCalls === 0,
        JSON.stringify({ requests: adapter.requests.length, status: agent.status, inbox: agent.inbox.nextTurn.length, wakeCalls, working: channel.working }))
    } finally {
      gate.resolve()
      channel.releaseContributions()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 7: real PromptInput + real Channel + real AgentLoop — Esc docks
  // the queued follow-up (own id withdrawn, inbox empty so nothing auto-wakes)
  // and empty-draft Enter delivers the parked dock exactly once.
  {
    const { ctx, adapter } = await setup(['hang', textResponse('dock reply')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-d'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const channel = createChannel(ctx, agent, { model: 'mock', provider: 'mock', cwd: '/tmp', activity: false, handle })
    class FakeStdin extends PassThrough {
      isTTY = true
      setRawMode() { return this }
      ref() { return this }
      unref() { return this }
    }
    let rendered = ''
    const stdout = Object.assign(new Writable({
      write(chunk: unknown, _encoding: string, callback: () => void) {
        rendered += String(chunk)
        callback()
      },
    }), { columns: 100, rows: 30, isTTY: true })
    const stderr = Object.assign(new Writable({ write(_chunk: unknown, _encoding: string, callback: () => void) { callback() } }), { isTTY: true })
    const stdin = new FakeStdin()
    function Host() {
      React.useSyncExternalStore(
        (listener: () => void) => channel.subscribe(listener),
        () => channel.version,
      )
      return React.createElement(PromptInput, {
        channel,
        helpOpen: false,
        onToggleHelp() {},
        onRunCommand: () => false,
        selectionActive: false,
      })
    }
    const app = await render(React.createElement(Host), { stdout, stderr, stdin, exitOnCtrlC: false, patchConsole: false })
    try {
      await settle(() => rendered.length > 0)
      stdin.write('active')
      await settle(() => rendered.includes('active'))
      stdin.write('\r')
      await settled(() => adapter.requests.length === 1)
      stdin.write('D1')
      await settle(() => rendered.includes('D1'))
      stdin.write('\t')
      await settled(() => channel.pending.length === 1 && channel.pending[0]?.text === 'D1')
      check('PromptInput Tab queues the follow-up in the live inbox',
        channel.pending[0]?.docked !== true && agent.inbox.nextTurn.length === 1,
        JSON.stringify({ pending: channel.pending.map(item => ({ text: item.text, docked: item.docked })), inbox: agent.inbox.nextTurn.length }))
      stdin.write('\x1b')
      const docked = await settled(() => channel.status === 'idle' && channel.pending.length === 1 && channel.pending[0]?.docked === true)
      await new Promise(resolve => setImmediate(resolve))
      check('PromptInput Esc docks D1 and the stopped dock never auto-replays',
        docked && JSON.stringify(userTexts(agent)) === JSON.stringify(['active']) && adapter.requests.length === 1,
        JSON.stringify({ docked, pending: channel.pending.map(item => ({ text: item.text, docked: item.docked })), texts: userTexts(agent), requests: adapter.requests.length }))
      stdin.write('\r')
      await settled(() => adapter.requests.length === 2)
      await agent.whenIdle()
      check('PromptInput empty-draft Enter delivers the dock once',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active', 'D1']) && adapter.requests.length === 2
          && channel.pending.length === 0,
        JSON.stringify({ texts: userTexts(agent), requests: adapter.requests.length, pending: channel.pending.map(item => item.text) }))
    } finally {
      app.unmount()
      channel.releaseContributions()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 8: old host / fake Agent without wake() stays inert and does not
  // throw; idle status never wakes, and cancel wakes only with queued work.
  {
    const handlers = new Map<string, (payload: unknown) => void>()
    const fakeCtx = (map: Map<string, (payload: unknown) => void>) => ({
      on(event: string, handler: (payload: unknown) => void) {
        map.set(event, handler)
        return () => map.delete(event)
      },
      effect: () => () => undefined,
      get: () => undefined,
    })
    const oldAgent = {
      id: 'old-host',
      status: 'idle' as 'idle' | 'running',
      session: { id: 'old-host', header: { cwd: '/tmp' } },
      options: {},
      inbox: { nextTurn: [messageOf('pending')], nextStep: [], remove: () => true },
      followup() {},
      steer() {},
      cancel() {},
    }
    const oldSession = createDshSession(fakeCtx(handlers) as never, { agent: oldAgent, handle: undefined } as never)
    const oldUnsub = oldSession.subscribe(() => undefined)
    let oldThrew = false
    try {
      handlers.get('agent/status')?.({ agent: oldAgent, status: 'idle' })
      oldAgent.status = 'running'
      await oldSession.submit(nativeSubmit('queued'), 'followup')
      await oldSession.cancel('user')
    } catch { oldThrew = true }
    check('old host without wake() handles idle status and a user cancel with queued work without throwing',
      oldThrew === false)
    oldUnsub()

    let wakeCalled = 0
    const cancelOptions: unknown[] = []
    const handlersWithWake = new Map<string, (payload: unknown) => void>()
    const newAgent = {
      ...oldAgent,
      id: 'new-host',
      status: 'idle' as 'idle' | 'running',
      inbox: { nextTurn: [messageOf('pending')], nextStep: [], remove: () => true },
      cancel(cause: unknown, options?: unknown) { cancelOptions.push({ cause, options }) },
      wake() { wakeCalled += 1 },
    }
    const newSession = createDshSession(fakeCtx(handlersWithWake) as never, { agent: newAgent, handle: undefined } as never)
    const newUnsub = newSession.subscribe(() => undefined)
    handlersWithWake.get('agent/status')?.({ agent: newAgent, status: 'idle' })
    check('idle status never auto-wakes even with pending inbox work and wake()',
      wakeCalled === 0, String(wakeCalled))
    // A plain user cancel with no queued session input does not wake either.
    newAgent.status = 'running'
    await newSession.cancel('user')
    check('plain user cancel without queued session input stays parked', wakeCalled === 0, String(wakeCalled))
    // With queued session input and a running agent, the shape-probed wake runs once.
    await newSession.submit(nativeSubmit('Q2'), 'followup')
    await newSession.cancel('user')
    check('shape-probed wake() runs once for a plain user cancel that keeps queued work',
      wakeCalled === 1
        && JSON.stringify(cancelOptions.at(-1)) === JSON.stringify({ cause: { kind: 'user' }, options: { keepInbox: true } }),
      JSON.stringify({ wakeCalled, cancelOptions }))
    // N1: idle/maintenance phases (status idle) and a disposed session never wake.
    newAgent.status = 'idle'
    await newSession.cancel('user')
    check('idle agent with parked pending work does not wake on plain user cancel',
      wakeCalled === 1, String(wakeCalled))
    handlersWithWake.get('agent/disposed')?.({ agent: newAgent })
    newAgent.status = 'running'
    await newSession.cancel('user')
    check('disposed session does not wake on plain user cancel',
      wakeCalled === 1, String(wakeCalled))
    newUnsub()
  }

  console.log(`\n${checks - failures}/${checks} checks passed`)
  if (failures > 0) process.exitCode = 1
} catch (error) {
  failures += 1
  console.error('FAIL unexpected error', error)
  process.exitCode = 1
} finally {
  // ensure no hanging handles from failed scenarios
  process.exitCode ??= 0
}
