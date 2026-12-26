/**
 * Live Session facade: exclusive seq, inclusive source slice, lineage, and
 * the alpha.4 fork/end-seed trap (child snapshot length cannot determine the cut).
 *
 * Run: node --import tsx/esm scripts/verify-live-session.ts
 * Real newest-upstream seam (requires the checked-out upstream source aliases):
 *   TSX_TSCONFIG_PATH="$DSH_HARNESS_SOURCE_ROOT/tsconfig.base.json" \
 *     node --import tsx/esm scripts/verify-live-session.ts --real-upstream
 */
import fakeHome from './lib/fake-home.mjs'
import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  appendInterruptedTurnEnd,
  createSeededAgent,
  liveSessionCreateOptions,
  liveSessionOffset,
  liveSessionPhysicalSeedLength,
  liveSessionSeedMetadata,
  sliceLiveSessionSeed,
  snapshotLiveSessionEvents,
} from '../src/dsh-adapter/compat/liveSession.js'

let failed = 0
function check(name: string, ok: boolean, extra = ''): void {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? `  (${extra})` : ''}`)
  if (!ok) failed += 1
}

const ev = (seq: number, type: string) => ({ seq, time: seq, type, data: { turn: 0 } })
type OptionsView = {
  readonly meta: Record<string, unknown>
  readonly inheritedEventCount?: unknown
}

interface UpstreamSessionView {
  readonly header: Record<string, unknown>
  readonly inheritedEventCount: number
  readonly seq: number
  append(type: string, data: Record<string, unknown>): unknown
  snapshotEvents(fromSeq?: number, toSeqExclusive?: number): readonly {
    readonly type: string
    readonly seq: number
  }[]
  ownEvents(): readonly { readonly type: string; readonly seq: number }[]
}

/** `Session.create(id, seed, header, inheritedEventCount)` as the 0.2.2 line exported it. */
type UpstreamSessionCreate = (
  id: unknown,
  seed?: readonly unknown[],
  header?: Record<string, unknown>,
  inheritedEventCount?: number,
) => UpstreamSessionView

interface UpstreamSessionModule {
  readonly SESSION_FORMAT_VERSION: number
  SessionId(value: string): unknown
  SessionLogOffset(value: number): number
  /** Up to 0.2.2; from 0.2.3 the class lives in `dsh-session-store`. */
  readonly Session?: { readonly create: UpstreamSessionCreate }
  /** From 0.2.3: the checked log a Session's data starts from. */
  checkSessionLog?(id: unknown, header: unknown, seed: readonly unknown[], inheritedEventCount: unknown, state: 'snapshot'): unknown
  buildSessionHeader?(id: unknown): Record<string, unknown>
}

/**
 * The checkout's own Session construction: `dsh-session`'s `Session.create`
 * up to 0.2.2; from 0.2.3 `dsh-session-store`'s `Session.fromData` over
 * `dsh-session-data`'s array data, bound to a detached `sessionData` service
 * (in-memory creation, nothing to open), all loaded from the same source tree.
 */
async function upstreamSessionCreate(sourceRoot: string, upstream: UpstreamSessionModule): Promise<UpstreamSessionCreate> {
  if (typeof upstream.Session?.create === 'function') return upstream.Session.create.bind(upstream.Session)
  const sourceModule = (path: string) => import(pathToFileURL(resolve(sourceRoot, path)).href)
  const [store, data, cordis] = await Promise.all([
    sourceModule('packages/core/session-store/src/index.ts'),
    sourceModule('packages/core/session-data/src/index.ts'),
    import('@deepseek-ai/cordis'),
  ])
  const checkSessionLog = upstream.checkSessionLog!
  class DetachedSessionDataService extends data.SessionDataService {
    async createData(header: { readonly id: unknown }, options: { readonly seed?: readonly unknown[]; readonly inheritedEventCount?: unknown }) {
      return new data.ArraySessionData(checkSessionLog(header.id, header, options.seed ?? [], options.inheritedEventCount, 'snapshot'), this)
    }

    async open(id: unknown): Promise<never> {
      throw new Error(`detached Session data cannot open the stored Session "${String(id)}"`)
    }
  }
  const service = new DetachedSessionDataService(new cordis.Context())
  return (id, seed, header, inheritedEventCount) => {
    const log = checkSessionLog(id, header ?? upstream.buildSessionHeader!(id), seed ?? [], inheritedEventCount, 'snapshot')
    return store.Session.fromData(new data.ArraySessionData(log, service), { mode: 'create' }) as UpstreamSessionView
  }
}

const rc2 = {
  seq: 3,
  events: [ev(0, 'turn/start'), ev(1, 'user/message'), ev(2, 'turn/end')],
  header: { seedLength: 3, parentSession: 'parent' },
}

const alpha4 = {
  seq: 3,
  header: { isSeeded: true, parentSession: 'parent' },
  inheritedEventCount: 3,
  snapshotEvents() {
    return this._log
  },
  _log: [ev(0, 'turn/start'), ev(1, 'user/message'), ev(2, 'turn/end')],
}

function throwsMatching(run: () => unknown, pattern: RegExp): boolean {
  try {
    run()
    return false
  } catch (error) {
    return error instanceof Error && pattern.test(error.message)
  }
}

check('rc2 snapshot uses events', snapshotLiveSessionEvents(rc2).length === 3)
check('alpha4 snapshot uses snapshotEvents', snapshotLiveSessionEvents(alpha4).length === 3)
check('empty seq is exclusive 0', liveSessionOffset({ seq: 0, events: [] }) === 0)
check('seq is exclusive offset not last event seq', liveSessionOffset(rc2) === 3 && rc2.events.at(-1)!.seq === 2)
check(
  'invalid snapshot result fails loudly',
  throwsMatching(() => snapshotLiveSessionEvents({ snapshotEvents: () => ({}) }), /did not return an array/),
)
check(
  'missing live log API fails loudly',
  throwsMatching(() => snapshotLiveSessionEvents({ header: {} }), /neither snapshotEvents\(\) nor events/),
)

const whole = sliceLiveSessionSeed(alpha4)
check('omitted boundary copies whole source log', whole.length === 3 && whole[2]!.seq === 2)
const cut = sliceLiveSessionSeed(alpha4, 2)
check('inclusive boundary keeps seq <= boundary', cut.length === 3 && cut[2]!.seq === 2)
let pastEnd = false
try {
  sliceLiveSessionSeed(alpha4, 3)
} catch (error) {
  pastEnd = error instanceof Error && error.message.includes('does not exist')
}
check('boundary at exclusive seq is rejected', pastEnd)
check(
  'snapshot length must match exclusive seq',
  throwsMatching(
    () => sliceLiveSessionSeed({ seq: 4, events: rc2.events }),
    /snapshot length 3 does not match exclusive seq 4/,
  ),
)
check(
  'boundary must name the contiguous event at that index',
  throwsMatching(
    () => sliceLiveSessionSeed({ seq: 3, events: [ev(0, 'turn/start'), ev(7, 'user/message'), ev(2, 'turn/end')] }, 1),
    /does not match a contiguous event seq/,
  ),
)

const childSnapshot = [...alpha4._log, ev(3, 'session/end-seed')]
check(
  'child snapshot with end-seed is longer than inherited cut',
  childSnapshot.length !== alpha4.inheritedEventCount
    && childSnapshot.length === 4
    && whole.length === alpha4.inheritedEventCount,
)

let openTurn = false
try {
  sliceLiveSessionSeed({ seq: 2, events: [ev(0, 'turn/start'), ev(1, 'user/message')] }, 1)
} catch (error) {
  openTurn = error instanceof Error && error.message.includes('open turn')
}
check('open-turn slice is rejected', openTurn)
check(
  'omitted-boundary whole open turn is rejected',
  throwsMatching(
    () => sliceLiveSessionSeed({ seq: 2, events: [ev(0, 'turn/start'), ev(1, 'user/message')] }),
    /open turn/,
  ),
)

const inheritedRc2 = liveSessionSeedMetadata(rc2, 3)
check('rc2 inherited uses seedLength', inheritedRc2.meta.seedLength === 3 && inheritedRc2.inheritedEventCount === undefined)

const inheritedA4 = liveSessionSeedMetadata(alpha4, 3)
check(
  'alpha4 inherited uses isSeeded + inheritedEventCount',
  inheritedA4.meta.isSeeded === true && inheritedA4.inheritedEventCount === 3,
)

check('physical seedLength from live alpha4 seeded session', liveSessionPhysicalSeedLength(alpha4) === 3)
check('physical seedLength omitted for unseeded live session', liveSessionPhysicalSeedLength({ header: { isSeeded: false } }) === undefined)
check(
  'seeded live session never invents a missing cut',
  liveSessionPhysicalSeedLength({ header: { isSeeded: true } }) === undefined,
)

const rc2Options = liveSessionCreateOptions({
  sessionId: 'child-rc2' as never,
  seed: rc2.events as never,
  runtimeSession: rc2,
  inheritedCount: 3,
  cwd: '/tmp',
  parentSession: 'parent' as never,
  agentOptions: {},
}) as unknown as OptionsView
check(
  'rc2 create options keep lineage in meta.seedLength',
  rc2Options.meta.seedLength === 3
    && rc2Options.meta.isSeeded === undefined
    && rc2Options.inheritedEventCount === undefined,
)

const alpha4Options = liveSessionCreateOptions({
  sessionId: 'child-alpha4' as never,
  seed: alpha4._log as never,
  runtimeSession: alpha4,
  inheritedCount: 3,
  cwd: '/tmp',
  parentSession: 'parent' as never,
  agentOptions: {},
}) as unknown as OptionsView
check(
  'alpha4 create options keep exact top-level inherited cut',
  alpha4Options.meta.isSeeded === true
    && alpha4Options.meta.seedLength === undefined
    && alpha4Options.inheritedEventCount === 3,
)

const independentRc2Options = liveSessionCreateOptions({
  sessionId: 'independent-rc2' as never,
  seed: rc2.events as never,
  runtimeSession: rc2,
  inheritedCount: 3,
  cwd: '/tmp',
  agentOptions: {},
}) as unknown as OptionsView
check(
  'rc2 independent root keeps seed ownership without parent lineage',
  independentRc2Options.meta.seedLength === 3
    && independentRc2Options.meta.parentSession === undefined,
)

const independentA4Options = liveSessionCreateOptions({
  sessionId: 'independent-alpha4' as never,
  seed: alpha4._log as never,
  runtimeSession: alpha4,
  inheritedCount: 3,
  cwd: '/tmp',
  agentOptions: {},
}) as unknown as OptionsView
check(
  'alpha4 independent root keeps seed ownership without parent lineage',
  independentA4Options.meta.isSeeded === true
    && independentA4Options.inheritedEventCount === 3
    && independentA4Options.meta.parentSession === undefined,
)

const kept = [ev(0, 'turn/start'), ev(1, 'user/message')]
const inheritedBeforeCloser = kept.length
appendInterruptedTurnEnd(kept as never, 0)
const keptOptions = liveSessionCreateOptions({
  sessionId: 'child-closed' as never,
  seed: kept as never,
  runtimeSession: alpha4,
  inheritedCount: inheritedBeforeCloser,
  cwd: '/tmp',
  parentSession: 'parent' as never,
  agentOptions: {},
}) as unknown as OptionsView
check(
  'synthetic closer is child-owned, not part of inherited cut',
  kept.length === inheritedBeforeCloser + 1
    && kept.at(-1)?.type === 'turn/end'
    && keptOptions.inheritedEventCount === inheritedBeforeCloser,
)

type SeededOptionsView = {
  readonly meta?: Record<string, unknown>
  readonly seed?: unknown
  readonly inheritedEventCount?: unknown
  readonly agentOptions?: unknown
  readonly setup?: unknown
}

const seededHandle = { agent: { id: 'seeded' }, dispose: async () => {} }
const seededRequest = {
  sessionId: 'child-seeded',
  seed: alpha4._log,
  runtimeSession: alpha4,
  inheritedCount: 3,
  cwd: '/tmp/project',
  parentSession: 'parent',
  agentPreset: 'standard',
  agentOptions: { provider: 'provider', model: 'model' },
  setup: async () => {},
}

{
  let closeCalls = 0
  const data = { close: async () => { closeCalls += 1 } }
  let legacyCreates = 0
  let sessionCreate: { id: unknown; meta: Record<string, unknown>; options: Record<string, unknown> } | undefined
  const startCalls: { data: unknown; options: Record<string, unknown> }[] = []
  const ctx = {
    get: (name: string) => name === 'sessionData'
      ? {
          async create(id: unknown, meta: Record<string, unknown>, options: Record<string, unknown>) {
            sessionCreate = { id, meta, options }
            return data
          },
        }
      : undefined,
  }
  const agents = {
    async create() { legacyCreates += 1; return seededHandle },
    createFromData(d: unknown, options: Record<string, unknown>) {
      startCalls.push({ data: d, options })
      return Promise.resolve(seededHandle)
    },
  }
  const result = await createSeededAgent(ctx as never, agents as never, seededRequest as never)
  check(
    'seeded creation routes 0.3+/0.4.0 hosts through sessionData.create and createFromData',
    result === seededHandle && legacyCreates === 0 && startCalls.length === 1 && sessionCreate !== undefined,
  )
  check(
    'sessionData.create receives the meta, full seed, exact inherited cut and no parentSource',
    sessionCreate?.id === 'child-seeded'
      && sessionCreate.meta.isSeeded === true
      && sessionCreate.meta.seedLength === undefined
      && sessionCreate.meta.cwd === '/tmp/project'
      && sessionCreate.meta.parentSession === 'parent'
      && sessionCreate.meta.agentPreset === 'standard'
      && sessionCreate.options.seed === alpha4._log
      && sessionCreate.options.inheritedEventCount === 3
      && !('parentSource' in sessionCreate.options),
  )
  check(
    'createFromData receives the acquired data, 0.3.0 mode, agent options and setup',
    startCalls[0]?.data === data
      && startCalls[0]?.options.mode === 'create'
      && startCalls[0]?.options.agentOptions === seededRequest.agentOptions
      && startCalls[0]?.options.setup === seededRequest.setup,
  )
  check('successful handoff leaves the data open for the handle owner', closeCalls === 0)
}

{
  let seen: SeededOptionsView | undefined
  const agents = {
    async create(options: SeededOptionsView) { seen = options; return seededHandle },
  }
  await createSeededAgent({ get: () => undefined } as never, agents as never, seededRequest as never)
  check(
    'a host without createFromData/sessionData keeps the agents.create fallback',
    seen?.seed === alpha4._log
      && seen?.inheritedEventCount === 3
      && seen?.meta?.isSeeded === true
      && seen?.meta?.parentSession === 'parent',
  )
}

{
  let legacyCreates = 0
  let fromDataCalls = 0
  const agents = {
    async create(options: SeededOptionsView) { legacyCreates += 1; return options && seededHandle },
    createFromData() { fromDataCalls += 1; return Promise.resolve(seededHandle) },
  }
  await createSeededAgent({ get: () => undefined } as never, agents as never, seededRequest as never)
  check('createFromData without a mounted sessionData service also falls back', legacyCreates === 1 && fromDataCalls === 0)
}

{
  let closeCalls = 0
  const data = { close: async () => { closeCalls += 1 } }
  const failure = new Error('handoff threw synchronously')
  const ctx = { get: () => ({ async create() { return data } }) }
  const agents = {
    async create() { return seededHandle },
    createFromData() { throw failure },
  }
  let caught: unknown
  try {
    await createSeededAgent(ctx as never, agents as never, seededRequest as never)
  } catch (error) {
    caught = error
  }
  check('a synchronous handoff failure closes the acquired data handle', caught === failure && closeCalls === 1)
}

{
  const failure = new Error('sessionData.create failed')
  let fromDataCalls = 0
  const ctx = { get: () => ({ async create() { throw failure } }) }
  const agents = {
    async create() { return seededHandle },
    createFromData() { fromDataCalls += 1; return Promise.resolve(seededHandle) },
  }
  let caught: unknown
  try {
    await createSeededAgent(ctx as never, agents as never, seededRequest as never)
  } catch (error) {
    caught = error
  }
  check('a sessionData.create failure propagates before any handoff', caught === failure && fromDataCalls === 0)
}

async function verifyRealUpstreamSession(): Promise<void> {
  const sourceRoot = process.env.DSH_HARNESS_SOURCE_ROOT
  if (sourceRoot === undefined || sourceRoot.length === 0) {
    throw new Error('--real-upstream requires DSH_HARNESS_SOURCE_ROOT')
  }
  if (process.env.TSX_TSCONFIG_PATH === undefined) {
    throw new Error('--real-upstream requires TSX_TSCONFIG_PATH for upstream workspace source aliases')
  }

  const sessionEntry = pathToFileURL(resolve(sourceRoot, 'packages/core/session/src/index.ts')).href
  const upstream = await import(sessionEntry) as unknown as UpstreamSessionModule
  const createSession = await upstreamSessionCreate(sourceRoot, upstream)

  const parentId = upstream.SessionId('dsh-tui-real-upstream-parent')
  const source = createSession(parentId)
  source.append('turn/start', { turn: 1 })
  source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })

  const seed = sliceLiveSessionSeed(source)
  check(
    'real upstream source slice keeps one closed turn',
    seed.length === 2 && seed[0]?.type === 'turn/start' && seed[1]?.type === 'turn/end',
  )

  const childId = upstream.SessionId('dsh-tui-real-upstream-child')
  const request = liveSessionCreateOptions({
    sessionId: childId as never,
    seed,
    runtimeSession: source,
    inheritedCount: seed.length,
    cwd: process.cwd(),
    parentSession: parentId as never,
    agentOptions: {},
  }) as unknown as {
    readonly sessionId: unknown
    readonly seed: readonly unknown[]
    readonly meta: Record<string, unknown>
    readonly inheritedEventCount?: unknown
  }

  check(
    'real upstream create options use isSeeded and exact inherited count',
    request.meta['isSeeded'] === true
      && request.meta['seedLength'] === undefined
      && request.inheritedEventCount === 2,
  )

  const header = {
    version: upstream.SESSION_FORMAT_VERSION,
    id: request.sessionId,
    createdAt: Date.now(),
    cwd: request.meta['cwd'],
    parentSession: request.meta['parentSession'],
    isSeeded: request.meta['isSeeded'],
  }
  const child = createSession(
    request.sessionId,
    request.seed,
    header,
    upstream.SessionLogOffset(Number(request.inheritedEventCount)),
  )
  const childSnapshot = snapshotLiveSessionEvents(child)
  const childOwnEvents = child.ownEvents()

  check(
    'real upstream Session accepts adapter create options',
    child.header['isSeeded'] === true
      && child.inheritedEventCount === 2
      && child.seq === 3,
  )
  check(
    'real upstream Session keeps end-seed child-owned',
    childSnapshot.at(-1)?.type === 'session/end-seed'
      && childOwnEvents.length === 1
      && childOwnEvents[0]?.type === 'session/end-seed',
  )
  check(
    'real upstream physical seed cut remains inherited prefix length',
    liveSessionPhysicalSeedLength(child) === 2,
  )

  // Real 0.4.0 composition: AgentLoop + SessionStore + SessionData + JSONL.
  // Exercise the TUI's actual fork/rewind/tree actions and the seeded-create
  // failure paths against the real JSONL write lease.
  const home = fakeHome
  process.env.DSH_HOME = join(home, '.dsh')
  process.env.DSH_TUI_LANG = 'en'
  const workdir = join(home, 'real-upstream-work')
  mkdirSync(workdir, { recursive: true })
  const sessionsRoot = join(process.env.DSH_HOME, 'sessions')

  const [{ Context }, testkit, agentLoopModule, jsonlModule, llmModule] = await Promise.all([
    import('@deepseek-ai/cordis'),
    import('@deepseek-ai/dsh-agent-loop-testkit'),
    import('@deepseek-ai/dsh-agent-loop'),
    import('@deepseek-ai/dsh-session-persistence-jsonl'),
    import('@deepseek-ai/dsh-llm'),
  ])
  const AgentLoop = agentLoopModule.default
  const JsonlPersistence = 'default' in jsonlModule ? jsonlModule.default : jsonlModule
  const createUserMessage = llmModule.createUserMessage
  const createAssistantMessage = llmModule.createAssistantMessage
  const SessionId = upstream.SessionId as (value: string) => unknown
  const ctx = new Context()
  const created: { dispose(): Promise<void> }[] = []
  try {
    await testkit.mountAgentLoopTestDependencies(ctx)
    await ctx.plugin(JsonlPersistence, { root: sessionsRoot, compression: 'none' })
    await ctx.plugin(AgentLoop, {})

    const sourceId = SessionId('real-fork-source') as never
    const source = await ctx.agents.create({
      sessionId: sourceId,
      meta: { cwd: workdir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    created.push(source)
    const session = source.agent.session
    const appendTurn = (turn: number, text: string): void => {
      session.append('turn/start', { turn })
      session.append('step/start', { turn, step: 1 })
      session.append('user/message', createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }), { surfaceOp: 'append' })
      session.append('assistant/message', {
        turn, step: 1, stream: [],
        message: createAssistantMessage({ content: [{ type: 'text', text: `reply ${turn}` }], source: { provider: 'mock', model: 'mock' } }),
      }, { surfaceOp: 'append' })
      session.append('step/end', { turn, step: 1 })
      session.append('turn/end', { turn, reason: { kind: 'completed' } })
    }
    appendTurn(1, 'first prompt')
    appendTurn(2, 'second prompt')
    await ctx.sessions.flush(session)
    const sourceEvents = snapshotLiveSessionEvents(session)

    const { createForkSessionAction } = await import('../src/dsh-adapter/channel/session-fork.js')
    const { createRewindToAction } = await import('../src/dsh-adapter/channel/session-rewind.js')
    const { createTreeRewindAction } = await import('../src/dsh-adapter/channel/session-tree-actions.js')
    const { createDshSession, dshHandleOf } = await import('../src/dsh-adapter/backend/session.js')

    // /fork: detached child over the complete source log.
    const forkNotices: string[] = []
    let forkChildId = ''
    let forkChildSession: typeof session | undefined
    let forkChildInherited: number | undefined
    const fork = createForkSessionAction(ctx, {
      working: false, cwd: workdir, provider: 'mock', model: 'mock', modelDisplay: 'mock', sessionTitle: 'source',
    }, {
      owner: { current: () => true },
      settleCompaction: async () => {},
      notify: (text: string) => { forkNotices.push(text) },
      source: () => session,
      createDetachedHandle: async (create: () => Promise<{ agent: { id: unknown; session: typeof session }; dispose(): Promise<void> }>) => {
        const handle = await create()
        forkChildId = String(handle.agent.id)
        forkChildSession = handle.agent.session
        forkChildInherited = (handle.agent.session as unknown as { inheritedEventCount?: number }).inheritedEventCount
        return { handle, release: async () => { await handle.dispose() } }
      },
    })
    check('real stack /fork completes and reports the child', await fork() === true && forkNotices.length === 1 && forkChildSession !== undefined)
    check(
      'real stack /fork child header and inherited cut',
      forkChildSession?.header.parentSession === sourceId
        && forkChildSession?.header.isSeeded === true
        && forkChildInherited === sourceEvents.length,
    )
    check(
      'real stack /fork child appends one inherited marker after the copied prefix',
      JSON.stringify(snapshotLiveSessionEvents(forkChildSession).map(event => event.type))
        === JSON.stringify([...sourceEvents.map(event => event.type), 'session/end-seed']),
    )
    {
      const reader = await ctx.sessionPersistence.open(SessionId(forkChildId), 'read')
      try {
        const stored = (await reader.read()).events
        check(
          'real stack /fork persists the full prefix and inherited marker',
          stored.length >= sourceEvents.length + 1
            && stored.slice(0, sourceEvents.length).every((event: { seq: number }, index: number) => event.seq === index)
            && stored[sourceEvents.length]?.type === 'session/end-seed',
        )
      } finally {
        await reader.close()
      }
    }

    // /rewind: cut before the second turn, adopt the new live child.
    const rewindNotices: string[] = []
    let adopted: import('../src/agent/session.js').AgentSession | undefined
    const binding = {
      agent: source.agent,
      session: createDshSession(ctx, source),
      capture: () => ({ session, agent: source.agent, generation: 1 }),
      prepare: async (_capture: unknown, create: () => Promise<import('../src/agent/session.js').AgentSession>) => await create(),
      isCurrent: () => true,
      abandon: async (candidate: import('../src/agent/session.js').AgentSession) => { await candidate.dispose() },
    }
    const rewind = createRewindToAction(ctx, { working: false, cwd: workdir, provider: 'mock', model: 'mock' }, {
      owner: { current: () => true },
      binding,
      settleCompaction: async () => {},
      notify: (text: string) => { rewindNotices.push(text) },
      adoptForkedAgent: (candidate: import('../src/agent/session.js').AgentSession) => {
        adopted = candidate
        return String(session.id)
      },
      notifySessionSwitched: () => {},
    })
    const secondUser = sourceEvents.filter(event => event.type === 'user/message')[1]!
    const rewoundText = await rewind({ seq: secondUser.seq, text: 'second prompt' } as never)
    const rewindChild = adopted === undefined ? undefined : (dshHandleOf(adopted).agent.session as unknown as typeof session)
    const expectedRewindCut = sourceEvents.slice(0, 6)
    check('real stack /rewind hands its prompt back for editing', rewoundText === 'second prompt' && rewindNotices.length === 0 && rewindChild !== undefined)
    check(
      'real stack /rewind child keeps the exact closed-turn prefix and lineage',
      rewindChild?.header.parentSession === sourceId
        && rewindChild?.header.isSeeded === true
        && rewindChild?.inheritedEventCount === expectedRewindCut.length
        && JSON.stringify(snapshotLiveSessionEvents(rewindChild).slice(0, expectedRewindCut.length))
          === JSON.stringify(expectedRewindCut),
    )
    check(
      'real stack /rewind child owns its inherited marker at the cut',
      snapshotLiveSessionEvents(rewindChild)[expectedRewindCut.length]?.type === 'session/end-seed',
    )
    if (adopted !== undefined) {
      await adopted.dispose()
      const reader = await ctx.sessionPersistence.open(SessionId(String(rewindChild!.id)), 'read')
      try {
        const stored = (await reader.read()).events
        check(
          'real stack /rewind child log is persisted with its cut',
          stored.length >= expectedRewindCut.length + 1
            && stored.slice(0, expectedRewindCut.length).every((event: { seq: number }, index: number) => event.seq === index)
            && stored[expectedRewindCut.length]?.type === 'session/end-seed',
        )
      } finally {
        await reader.close()
      }
    }

    // /tree cross-session fork: another persisted Session is the seed source.
    const treeSourceId = SessionId('real-tree-source') as never
    const treeSource = await ctx.agents.create({
      sessionId: treeSourceId,
      meta: { cwd: workdir },
      agentOptions: { provider: 'mock', model: 'mock' },
    })
    created.push(treeSource)
    treeSource.agent.session.append('turn/start', { turn: 1 })
    treeSource.agent.session.append('step/start', { turn: 1, step: 1 })
    treeSource.agent.session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'tree prompt' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    treeSource.agent.session.append('step/end', { turn: 1, step: 1 })
    treeSource.agent.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await ctx.sessions.flush(treeSource.agent.session)
    const treeEvents = snapshotLiveSessionEvents(treeSource.agent.session)
    const treeUserSeq = treeEvents.find(event => event.type === 'user/message')!.seq
    const treeNotices: string[] = []
    let treeAdopted: import('../src/agent/session.js').AgentSession | undefined
    const tree = createTreeRewindAction(ctx, { working: false, cwd: workdir, provider: 'mock', model: 'mock' }, {
      owner: { current: () => true },
      binding,
      settleCompaction: async () => {},
      notify: (text: string) => { treeNotices.push(text) },
      adoptForkedAgent: (candidate: import('../src/agent/session.js').AgentSession) => {
        treeAdopted = candidate
        return String(session.id)
      },
      notifySessionSwitched: () => {},
    })
    const treeResult = await tree(String(treeSourceId), treeUserSeq, 'fork')
    const treeChild = treeAdopted === undefined ? undefined : (dshHandleOf(treeAdopted).agent.session as unknown as typeof session)
    const treeChildEvents = snapshotLiveSessionEvents(treeChild)
    check('real stack /tree cross-session fork completes', treeResult === '' && treeNotices.length === 0 && treeChild !== undefined)
    check(
      'real stack /tree cross-session child names the persisted source and cut',
      treeChild?.header.parentSession === treeSourceId
        && treeChild?.header.isSeeded === true
        && treeChild?.inheritedEventCount === treeUserSeq + 1
        && treeChildEvents[treeUserSeq + 1]?.type === 'session/end-seed',
    )
    check(
      'real stack /tree cross-session child closes the open inherited turn',
      treeChildEvents.some((event: { type: string; data?: { reason?: { kind?: string } } }) =>
        event.type === 'turn/end' && event.data?.reason?.kind === 'aborted')
        && treeChildEvents.some((event: { type: string }) => event.type === 'step/end'),
    )
    if (treeAdopted !== undefined) {
      await treeAdopted.dispose()
      const reader = await ctx.sessionPersistence.open(SessionId(String(treeChild!.id)), 'read')
      try {
        const stored = (await reader.read()).events
        check(
          'real stack /tree cross-session child log is persisted and valid',
          stored.length >= treeChildEvents.length && stored[treeUserSeq + 1]?.type === 'session/end-seed',
        )
      } finally {
        await reader.close()
      }
    }

    // Failure paths: real sessionData write leases must be released.
    const closedPrefix = sourceEvents.slice(0, 6)
    const setupFailureId = SessionId('real-seeded-setup-failure') as never
    const observedSessionData = ctx.sessionData
    let setupCloses = 0
    const observedCtx = {
      get: (name: string) => name === 'sessionData'
        ? {
            async create(id: unknown, meta: unknown, options: unknown) {
              const data = await observedSessionData.create(id as never, meta as never, options as never)
              return new Proxy(data, {
                get(target: Record<PropertyKey, unknown>, prop: PropertyKey) {
                  if (prop === 'close') {
                    return async () => { setupCloses += 1; await (target.close as () => Promise<void>).call(target) }
                  }
                  const value = Reflect.get(target, prop, target)
                  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
                },
              })
            },
          }
        : ctx.get(name),
      logger: ctx.logger,
    }
    let setupFailure: unknown
    try {
      await createSeededAgent(observedCtx as never, ctx.agents, {
        sessionId: setupFailureId,
        seed: closedPrefix,
        runtimeSession: session,
        inheritedCount: closedPrefix.length,
        cwd: workdir,
        parentSession: sourceId,
        agentOptions: { provider: 'mock', model: 'mock' },
        setup: async () => { throw new Error('seeded setup boom') },
      } as never)
    } catch (error) {
      setupFailure = error
    }
    check(
      'real stack seeded setup failure closes the acquired data and publishes no agent',
      setupFailure !== undefined && setupCloses === 1 && ctx.agents.get(setupFailureId) === undefined,
    )
    let reopened: { close(): Promise<void> } | undefined
    try {
      reopened = await observedSessionData.open(setupFailureId, { mode: 'write' })
    } catch {
      reopened = undefined
    }
    check('real stack seeded setup failure releases the JSONL write lease', reopened !== undefined)
    if (reopened !== undefined) await reopened.close()

    const syncFailureId = SessionId('real-seeded-sync-failure') as never
    let syncCloses = 0
    const syncCtx = {
      get: (name: string) => name === 'sessionData'
        ? {
            async create(id: unknown, meta: unknown, options: unknown) {
              const data = await observedSessionData.create(id as never, meta as never, options as never)
              return new Proxy(data, {
                get(target: Record<PropertyKey, unknown>, prop: PropertyKey) {
                  if (prop === 'close') {
                    return async () => { syncCloses += 1; await (target.close as () => Promise<void>).call(target) }
                  }
                  const value = Reflect.get(target, prop, target)
                  return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value
                },
              })
            },
          }
        : ctx.get(name),
      logger: ctx.logger,
    }
    const syncFailure = new Error('sync handoff boom')
    let syncError: unknown
    try {
      await createSeededAgent(syncCtx as never, {
        create: ctx.agents.create.bind(ctx.agents),
        createFromData: () => { throw syncFailure },
      } as never, {
        sessionId: syncFailureId,
        seed: closedPrefix,
        runtimeSession: session,
        inheritedCount: closedPrefix.length,
        cwd: workdir,
        agentOptions: { provider: 'mock', model: 'mock' },
      } as never)
    } catch (error) {
      syncError = error
    }
    check('real stack synchronous handoff failure closes its data handle', syncError === syncFailure && syncCloses === 1)
    let reacquired: { close(): Promise<void> } | undefined
    try {
      reacquired = await observedSessionData.create(
        syncFailureId,
        { cwd: workdir, isSeeded: true },
        { seed: closedPrefix, inheritedEventCount: 6 },
      )
    } catch {
      reacquired = undefined
    }
    check('real stack synchronous handoff failure leaves the session id writable', reacquired !== undefined)
    if (reacquired !== undefined) await reacquired.close()

    const collisionId = SessionId('real-seeded-collision') as never
    const existing = await ctx.agents.create({ sessionId: collisionId, meta: { cwd: workdir } })
    created.push(existing)
    let collisionFromData = 0
    let collisionError: unknown
    try {
      await createSeededAgent(ctx, {
        create: ctx.agents.create.bind(ctx.agents),
        createFromData: (...args: unknown[]) => {
          collisionFromData += 1
          return (ctx.agents.createFromData as (...rest: unknown[]) => Promise<unknown>)(...args)
        },
      } as never, {
        sessionId: collisionId,
        seed: closedPrefix,
        runtimeSession: session,
        inheritedCount: closedPrefix.length,
        cwd: workdir,
        agentOptions: { provider: 'mock', model: 'mock' },
      } as never)
    } catch (error) {
      collisionError = error
    }
    check(
      'real stack sessionData.create failure propagates before handoff',
      collisionError !== undefined && collisionFromData === 0,
    )
  } finally {
    for (const handle of created.reverse()) await handle.dispose().catch(() => undefined)
    await ctx.fiber.dispose().catch(() => undefined)
  }
}

if (process.argv.includes('--real-upstream')) await verifyRealUpstreamSession()

process.exit(failed === 0 ? 0 : 1)
