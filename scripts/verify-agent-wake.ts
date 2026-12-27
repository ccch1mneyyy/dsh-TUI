/**
 * DSH `Agent.wake()` + PromptInput stopped-dock behavior (PR 5 / #2314).
 *
 * Runs against the real 0.4.0-rc.1 agent loop and JSONL-free in-memory
 * session layer:
 *  1. the live Agent exposes `wake()` and an external
 *     `cancel({ kind: 'user' }, { keepInbox: true })` parks queued inbox work
 *     after the turn aborts — the DSH session wrapper shape-probes `wake()`
 *     on the idle transition and resumes the preserved inbox;
 *  2. the channel-level dock path (`pendingRetraction.interrupt(ids, {
 *     abortTurn: true })` followed by dock delivery) withdraws its own ids
 *     first, so the idle wake is a no-op and the parked dock sends exactly
 *     once when delivered;
 *  3. plain user cancellation keeps the queue flowing as the next turn;
 *  4. a real PromptInput + Channel dock: Esc parks the queued follow-up and
 *     keeps it parked after the abort, and empty-draft Enter delivers it once;
 *  5. an old host / fake Agent without `wake()` stays inert on idle.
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

class MockAdapter extends LlmAdapter {
  requests: unknown[] = []
  constructor(private readonly script: (unknown[] | 'hang')[]) { super() }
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
    for (const chunk of entry) {
      if (options.signal?.aborted) throw new Error('aborted')
      yield chunk
    }
  }
}

async function setup(script: (unknown[] | 'hang')[]) {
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
  // Scenario 1: external keepInbox cancel leaves inbox + idle; wrapper wakes it.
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
      // The wrapper's status listener called wake() on idle; wait for the
      // preserved turn to finish.
      await settled(() => adapter.requests.length === 2 && agent.inbox.nextTurn.length === 0)
      check('keepInbox cancel leaves the preserved inbox to the idle wake()',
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
      await Promise.resolve()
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

  // Scenario 3: TUI plain user cancel (keepInbox) keeps the queue and the idle
  // wake resumes it as the next turn, without inserting a duplicate.
  {
    const { ctx, adapter } = await setup(['hang', textResponse('q2 reply')])
    const handle = await ctx.agents.create({ sessionId: brandString('wake-c'), agentOptions: { provider: 'mock', model: 'mock' } })
    const { agent } = handle
    const dsh = createDshSession(ctx, handle)
    const unsub = dsh.subscribe(() => undefined)
    try {
      await dsh.submit(nativeSubmit('active'), 'followup')
      await settled(() => adapter.requests.length === 1)
      const queued = nativeSubmit('Q2')
      await dsh.submit(queued, 'followup')
      check('queued follow-up sits in the inbox while the turn runs', agent.inbox.nextTurn.length === 1)
      const receipt = await dsh.cancel('user')
      check('plain user cancel reports the kept id', receipt.outcome === 'confirmed' && receipt.stillQueued.includes(queued.clientMessageId), JSON.stringify(receipt))
      await settled(() => adapter.requests.length === 2 && agent.inbox.nextTurn.length === 0)
      await agent.whenIdle()
      check('idle wake runs the preserved queue once after plain user cancel',
        JSON.stringify(userTexts(agent)) === JSON.stringify(['active', 'Q2']) && adapter.requests.length === 2,
        JSON.stringify({ texts: userTexts(agent), requests: adapter.requests.length }))
    } finally {
      unsub()
      await handle.dispose()
      await ctx.fiber.dispose()
    }
  }

  // Scenario 4: real PromptInput + real Channel + real AgentLoop — Esc docks
  // the queued follow-up (own id withdrawn, inbox empty so idle wake is inert)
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

  // Scenario 5: old host / fake Agent without wake() stays inert and does not throw.
  {
    const handlers = new Map<string, (payload: unknown) => void>()
    let wakeCalled = 0
    const handlersWithWake = new Map<string, (payload: unknown) => void>()
    const fakeCtx = (map: Map<string, (payload: unknown) => void>) => ({
      on(event: string, handler: (payload: unknown) => void) {
        map.set(event, handler)
        return () => map.delete(event)
      },
      effect: () => () => undefined,
      get: () => undefined,
    })
    const baseAgent = (id: string) => ({
      id,
      status: 'idle',
      session: { id, header: { cwd: '/tmp' } },
      options: {},
      inbox: { nextTurn: [messageOf('pending')], nextStep: [] },
      followup() {},
      steer() {},
      cancel() {},
    })
    const oldAgent = baseAgent('old-host')
    const oldSession = createDshSession(fakeCtx(handlers) as never, { agent: oldAgent, handle: undefined } as never)
    const oldUnsub = oldSession.subscribe(() => undefined)
    const oldStatus = handlers.get('agent/status')
    let oldThrew = false
    try { oldStatus?.({ agent: oldAgent, status: 'idle' }) } catch { oldThrew = true }
    check('old host without wake() handles an idle pending status without throwing', oldThrew === false)
    oldUnsub()

    const newAgent = { ...baseAgent('new-host'), wake() { wakeCalled += 1 } }
    const newSession = createDshSession(fakeCtx(handlersWithWake) as never, { agent: newAgent, handle: undefined } as never)
    const newUnsub = newSession.subscribe(() => undefined)
    const newStatus = handlersWithWake.get('agent/status')
    newStatus?.({ agent: newAgent, status: 'idle' })
    check('shape-probed wake() runs only for idle agents with pending inbox work', wakeCalled === 1, String(wakeCalled))
    newAgent.inbox.nextTurn.length = 0
    newStatus?.({ agent: newAgent, status: 'idle' })
    check('idle wake is a no-op when the inbox has no pending work', wakeCalled === 1, String(wakeCalled))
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
