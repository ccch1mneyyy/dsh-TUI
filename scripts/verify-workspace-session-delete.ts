/**
 * Permanent session deletion + `workspace/session-stop` lifecycle regression
 * (PR 5 / #2314).
 *
 * Covers:
 *  1. `deleteSession` over a real 0.4.0 `WorkspaceRegistry` + real JSONL
 *     persistence: cascade-deleted root + subagent/side descendants clean every
 *     local trace (listing snapshot, MRU, agent-view ledger, resume target),
 *     while an ordinary rewind child and unrelated sessions stay intact; the
 *     host's `workspace/session-deleted` announcement cleans local traces for
 *     external deletions too, and deleting a session this process parks in
 *     `backgroundHandles` releases the handle before the registry takes locks.
 *  2. Host deletion refusals (`WorkspaceSessionDeleteOriginError`,
 *     `SessionAlreadyOwnedError`, `WorkspaceSessionReleaseTimeoutError`,
 *     `WorkspaceUnknownSessionError`, unsupported storage) surface an explicit
 *     localized notification and never delete local cache/resume state; a
 *     Channel owner unloaded while `deleteSession` awaits suppresses its
 *     failure notification and dead-channel callbacks while local disk/MRU/
 *     agent-view-ledger cleanup still runs, and a late
 *     `workspace/session-deleted` dispatch is ignored.
 *  3. `workspace/session-stop` release: both `{ sessionIds }` (0.4.0+) and the
 *     legacy `{ sessionId }` payload cancel + dispose only this process's
 *     foreground/background target handles, release only their mount claims,
 *     restore an unclosed background handle after a failed dispose so a retry
 *     can close it and release the claim, and leave unrelated handles and a
 *     foreign owner ledger untouched. The
 *     listener is also wired through a real Channel foreground binding.
 *  4. Old hosts (no `workspaceRegistry` / no `deleteSession`) keep the local
 *     `deleteSessionLog` fallback.
 *  5. Cross-process occupancy: another TUI's mounted session is refused with
 *     its pid before touching the registry or local state; once free, an
 *     unrelated foreign claim does not make this process's deletion collide.
 *
 * Run: node --import tsx/esm scripts/verify-workspace-session-delete.ts
 */
process.env.DSH_TUI_LANG = 'en'
const { mkdtempSync, mkdirSync, rmSync, writeFileSync, realpathSync } = await import('node:fs')
const { tmpdir } = await import('node:os')
const { join } = await import('node:path')
const { spawn } = await import('node:child_process')
const { randomUUID } = await import('node:crypto')

const sandbox = realpathSync(mkdtempSync(join(tmpdir(), 'dsh-tui-ws-delete-')))
const home = join(sandbox, 'home')
const dshHome = join(sandbox, 'dsh')
const sessionRoot = join(dshHome, 'sessions')
mkdirSync(home, { recursive: true })
mkdirSync(sessionRoot, { recursive: true })
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = dshHome
process.env.DSH_TUI_SESSION_ROOT = sessionRoot

const [
  { Context },
  { SessionId },
  { default: Storage },
  StorageDomain,
  StorageJson,
  JsonlPersistenceModule,
  { default: WorkspaceRegistry, WorkspaceSessionDeleteUnsupportedError },
  { createSessionMetadataActions },
  { createSessionListing },
  { createChannel },
  { registerWorkspaceSessionStop, handleWorkspaceSessionStop, workspaceSessionStopIds },
  sessionHistory,
  sessionMounts,
  { readListingSnapshot },
  { t },
  { settled },
] = await Promise.all([
  import('@deepseek-ai/cordis'),
  import('@deepseek-ai/dsh-session'),
  import('@deepseek-ai/dsh-storage'),
  import('@deepseek-ai/dsh-storage-domain'),
  import('@deepseek-ai/dsh-storage-json'),
  import('@deepseek-ai/dsh-session-persistence-jsonl'),
  import('@deepseek-ai/dsh-workspace'),
  import('../src/dsh-adapter/channel/session-metadata.js'),
  import('../src/dsh-adapter/channel/session-listing.js'),
  import('../src/dsh-adapter/channel.js'),
  import('../src/dsh-adapter/channel/session-stop.js'),
  import('../src/sessionHistory.js'),
  import('../src/sessionMounts.js'),
  import('../src/dsh-adapter/sessions/snapshot.js'),
  import('../src/i18n.js'),
  import('./lib/term-test.mjs'),
])
const JsonlPersistence = 'default' in JsonlPersistenceModule ? JsonlPersistenceModule.default : JsonlPersistenceModule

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

const projectDir = join(sandbox, 'project')
mkdirSync(projectDir, { recursive: true })

type Persistence = {
  create(header: Record<string, unknown>): Promise<{ append(events: readonly unknown[]): Promise<void>; flush(): Promise<void>; close(): Promise<void> }>
  list(): Promise<readonly { header: { id: unknown } }[]>
  open(id: unknown, access: 'read' | 'write'): Promise<{ close(): Promise<void> }>
}

async function createStoredSession(persistence: Persistence, id: string, extra: Record<string, unknown> = {}): Promise<void> {
  const writer = await persistence.create({
    version: 4,
    id: SessionId(id),
    createdAt: Date.now(),
    isSeeded: false,
    cwd: projectDir,
    ...extra,
  })
  try {
    await writer.append([{
      type: 'user/message',
      seq: 0,
      time: Date.now(),
      data: {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: `prompt for ${id}` }],
        source: { kind: 'user' },
      },
      surfaceOp: 'append',
    }])
    await writer.flush()
  } finally {
    await writer.close()
  }
}

interface HostOptions {
  readonly deleteReleaseTimeoutMs?: number
  readonly persistenceRoot?: string
}

async function createHost(options: HostOptions = {}) {
  const root = options.persistenceRoot === undefined ? mkdtempSync(join(sandbox, 'host-')) : mkdtempSync(join(sandbox, 'host-'))
  mkdirSync(root, { recursive: true })
  const persistenceRoot = options.persistenceRoot ?? join(root, 'sessions')
  mkdirSync(persistenceRoot, { recursive: true })
  const ctx = new Context()
  const disposers: Array<() => unknown> = []
  const remember = (value: unknown): void => { if (typeof value === 'function') disposers.push(value) }
  remember(await ctx.plugin(Storage))
  remember(await ctx.plugin(StorageJson, { root: join(root, 'storages') }))
  remember(await ctx.plugin(StorageDomain, { backend: 'json' }))
  remember(await ctx.plugin(JsonlPersistence, { root: persistenceRoot, compression: 'zstd' }))
  const persistence = ctx.get('sessionPersistence') as Persistence
  return {
    ctx,
    persistence,
    persistenceRoot,
    remember,
    async mountRegistry(): Promise<void> {
      if (options.deleteReleaseTimeoutMs === undefined) remember(await ctx.plugin(WorkspaceRegistry))
      else remember(await ctx.plugin(WorkspaceRegistry, { deleteReleaseTimeoutMs: options.deleteReleaseTimeoutMs }))
    },
    async close(): Promise<void> {
      for (const dispose of disposers.reverse()) {
        try { await dispose() } catch { /* teardown */ }
      }
    },
  }
}

function makeMetadata(
  ctx: unknown,
  options: {
    readonly boundId: string
    readonly notify?: (text: string, opts?: { color?: string; timeoutMs?: number }) => unknown
    readonly forgetAgentView?: (id: string) => void
    readonly ownerCurrent?: () => boolean
    readonly setPersistedSessions?: (rows: readonly { readonly id: string }[]) => void
  },
) {
  const agent = { id: options.boundId, session: { id: options.boundId } }
  const capture = { agent }
  return createSessionMetadataActions(ctx as never, {
    owner: {
      current: () => options.ownerCurrent?.() ?? true,
      signal: new AbortController().signal,
      own: () => () => undefined,
    },
    binding: {
      agent: agent as never,
      capture: () => capture as never,
      isCurrent: () => true,
    },
    provider: () => 'deepseek',
    model: () => 'model',
    cwd: () => projectDir,
    emit: () => undefined,
    sessionTitle: () => '',
    setSessionTitle: () => undefined,
    setSessionColor: () => undefined,
    notify: options.notify,
    forgetAgentView: options.forgetAgentView ?? (() => undefined),
    setPersistedSessions: options.setPersistedSessions ?? (() => undefined),
    skillRegistryFor: () => undefined,
    skillViewOptions: () => ({ scope: {} as never, cwd: projectDir }),
  })
}

function mountLedgerPath(): string {
  return join(home, '.dsh-tui', 'session-mounts.json')
}
function writeMountLedger(owners: readonly { pid: number; startedAt: number; sessionIds: readonly string[] }[]): void {
  mkdirSync(join(home, '.dsh-tui'), { recursive: true })
  writeFileSync(mountLedgerPath(), JSON.stringify({ version: 1, owners }, null, 2))
}

interface FakeAgent {
  id: string
  status: string
  session: { id: string }
  canceled: string[]
  cancel(cause: unknown): void
}
function fakeAgent(id: string, status: 'running' | 'idle' = 'running'): FakeAgent {
  const agent: FakeAgent = {
    id,
    status,
    session: { id },
    canceled: [],
    cancel(cause) {
      agent.canceled.push(String((cause as { kind?: unknown })?.kind ?? cause))
      agent.status = 'idle'
    },
  }
  return agent
}
function fakeHandle(agent: FakeAgent, disposed: string[], fail?: Error) {
  let calls = 0
  return {
    agent,
    get calls() { return calls },
    async dispose(): Promise<void> {
      calls += 1
      disposed.push(agent.session.id)
      if (fail !== undefined) throw fail
    },
  }
}

try {
  // ── 1. Real registry cascade + local cleanup ──────────────────────────────
  console.log('--- 1. real WorkspaceRegistry deleteSession cascade cleanup ---')
  {
    const host = await createHost()
    try {
      // An ordinary rewind child stays; subagent/side descendants join the
      // deletion set, and their local traces must be cleaned too.
      await createStoredSession(host.persistence, 'bound-1')
      await createStoredSession(host.persistence, 'root-1')
      await createStoredSession(host.persistence, 'child-1', { parentSession: SessionId('root-1'), origin: 'subagent' })
      await createStoredSession(host.persistence, 'side-1', { parentSession: SessionId('root-1'), origin: 'side' })
      await createStoredSession(host.persistence, 'fork-1', { parentSession: SessionId('root-1'), origin: 'rewind' })
      await createStoredSession(host.persistence, 'other-1')
      await host.mountRegistry()
      const registry = host.ctx.get('workspaceRegistry') as {
        list(): readonly { sessionIds: readonly string[] }[]
        archivedSessionIds: readonly string[]
      }
      const workspace = registry.list()[0]
      check('real registry accounts all stored sessions in one workspace',
        workspace !== undefined && ['bound-1', 'root-1', 'child-1', 'side-1', 'fork-1', 'other-1'].every(id => workspace.sessionIds.includes(id)),
        JSON.stringify(workspace?.sessionIds))

      const forgetCalls: string[] = []
      const notices: string[] = []
      const metadata = makeMetadata(host.ctx, {
        boundId: 'bound-1',
        notify: text => { notices.push(text); return () => undefined },
        forgetAgentView: id => {
          forgetCalls.push(id)
          sessionHistory.forgetAgentViewSession(id)
        },
      })
      const rows = await metadata.listSessions()
      check('listSessions loads the real workspace listing',
        rows.some(row => row.id === 'root-1') && rows.some(row => row.id === 'child-1') && rows.some(row => row.id === 'other-1'),
        JSON.stringify(rows.map(row => row.id)))
      check('cachedSessions is populated before deletion', metadata.cachedSessions()?.some(row => row.id === 'root-1') === true)
      for (const id of ['bound-1', 'root-1', 'child-1', 'side-1', 'fork-1', 'other-1']) {
        sessionHistory.touchSession(id)
        sessionHistory.touchAgentViewSession(id)
      }
      sessionHistory.writeResumeTarget('child-1')

      const deleted = await metadata.deleteSession('root-1')
      check('deleteSession resolves true through the host protocol', deleted === true)
      check('success emits no failure notice', notices.length === 0, JSON.stringify(notices))
      check('cascade cleanups root + subagent + side ids',
        JSON.stringify(forgetCalls.slice().sort()) === JSON.stringify(['child-1', 'root-1', 'side-1']), JSON.stringify(forgetCalls))
      const remainingIds = (await host.persistence.list()).map(snapshot => String(snapshot.header.id)).sort()
      check('host storage keeps rewind child, unrelated session and the bound session',
        JSON.stringify(remainingIds) === JSON.stringify(['bound-1', 'fork-1', 'other-1']), JSON.stringify(remainingIds))
      check('workspace accounting drops deleted members only',
        JSON.stringify([...registry.list()[0]!.sessionIds].sort()) === JSON.stringify(['bound-1', 'fork-1', 'other-1']),
        JSON.stringify(registry.list()[0]!.sessionIds))
      const cachedIds = (metadata.cachedSessions() ?? []).map(row => row.id).sort()
      check('listing cache removes every cascaded id',
        !cachedIds.includes('root-1') && !cachedIds.includes('child-1') && !cachedIds.includes('side-1')
          && cachedIds.includes('fork-1') && cachedIds.includes('other-1'),
        JSON.stringify(cachedIds))
      const snapshotIds = (readListingSnapshot(host.persistence) ?? []).map(row => row.id)
      check('durable listing snapshot removes every cascaded id',
        !snapshotIds.includes('root-1') && !snapshotIds.includes('child-1') && !snapshotIds.includes('side-1')
          && snapshotIds.includes('fork-1') && snapshotIds.includes('other-1'),
        JSON.stringify(snapshotIds))
      const lastUsed = sessionHistory.readLastUsed()
      check('MRU forgets every cascaded id and keeps unrelated entries',
        !('root-1' in lastUsed) && !('child-1' in lastUsed) && !('side-1' in lastUsed) && 'fork-1' in lastUsed && 'other-1' in lastUsed,
        JSON.stringify(lastUsed))
      const agentView = sessionHistory.readAgentViewSessions()
      check('agent-view ledger forgets every cascaded id',
        !('root-1' in agentView) && !('child-1' in agentView) && !('side-1' in agentView) && 'fork-1' in agentView && 'other-1' in agentView,
        JSON.stringify(agentView))
      check('resume target pointing at a cascaded child is cleared', sessionHistory.readResumeTarget() === undefined, String(sessionHistory.readResumeTarget()))

      // Deleting an unrelated stored session keeps a resume target that is not
      // part of its deletion set.
      sessionHistory.writeResumeTarget('fork-1')
      const deletedOther = await metadata.deleteSession('other-1')
      check('second deletion succeeds', deletedOther === true)
      check('unrelated resume target survives another session deletion', sessionHistory.readResumeTarget() === 'fork-1', String(sessionHistory.readResumeTarget()))
    } finally {
      await host.close()
    }
  }

  // ── 1b. Host-announced deletion cleans local traces (external surface or
  // partial failure subset) even when this Channel did not call deleteSession.
  console.log('--- 1b. workspace/session-deleted event cleanup ---')
  {
    const host = await createHost()
    try {
      await createStoredSession(host.persistence, 'bound-7')
      await createStoredSession(host.persistence, 'external-7')
      await createStoredSession(host.persistence, 'keep-7')
      await host.mountRegistry()
      const forgetCalls: string[] = []
      const metadata = makeMetadata(host.ctx, {
        boundId: 'bound-7',
        forgetAgentView: id => {
          forgetCalls.push(id)
          sessionHistory.forgetAgentViewSession(id)
        },
      })
      await metadata.listSessions()
      for (const id of ['external-7', 'keep-7']) {
        sessionHistory.touchSession(id)
        sessionHistory.touchAgentViewSession(id)
      }
      sessionHistory.writeResumeTarget('external-7')
      const registry = host.ctx.get('workspaceRegistry') as {
        deleteSession(id: unknown): Promise<readonly unknown[]>
      }
      const result = await registry.deleteSession(SessionId('external-7'))
      check('external registry delete returns its deleted set', JSON.stringify(result.map(String)) === JSON.stringify(['external-7']), JSON.stringify(result))
      const cleaned = await settled(() =>
        metadata.cachedSessions()?.some(row => row.id === 'external-7') === false
        && !('external-7' in sessionHistory.readLastUsed())
        && !('external-7' in sessionHistory.readAgentViewSessions())
        && sessionHistory.readResumeTarget() === undefined,
      )
      check('workspace/session-deleted cleans listing cache, MRU, agent-view and resume target',
        cleaned && forgetCalls.includes('external-7'),
        JSON.stringify({ cleaned, forgetCalls, cached: metadata.cachedSessions()?.map(row => row.id) }))
      const snapshotIds = (readListingSnapshot(host.persistence) ?? []).map(row => row.id)
      check('event cleanup rewrites the durable listing snapshot',
        !snapshotIds.includes('external-7') && snapshotIds.includes('keep-7'),
        JSON.stringify(snapshotIds))
      check('event cleanup leaves unrelated local traces intact',
        metadata.cachedSessions()?.some(row => row.id === 'keep-7') === true
          && 'keep-7' in sessionHistory.readLastUsed()
          && 'keep-7' in sessionHistory.readAgentViewSessions(),
        JSON.stringify({ cached: metadata.cachedSessions()?.map(row => row.id), lastUsed: sessionHistory.readLastUsed() }))
    } finally {
      await host.close()
    }
  }

  // ── 1c. Deletion of a session this process parks in backgroundHandles:
  // the host dispatch releases the owned handle, closing the write lock, so
  // the same-process deletion succeeds rather than hitting a lock conflict.
  console.log('--- 1c. same-process parked handle deletion ---')
  {
    const host = await createHost()
    try {
      await createStoredSession(host.persistence, 'bound-8')
      await createStoredSession(host.persistence, 'parked-8')
      await host.mountRegistry()
      const writer = await host.persistence.open(SessionId('parked-8'), 'write')
      let writerClosed = false
      const closeWriter = async (): Promise<void> => {
        if (writerClosed) return
        writerClosed = true
        await writer.close()
      }
      const disposed: string[] = []
      const released: string[] = []
      const parkedAgent = fakeAgent('parked-8', 'idle')
      const parkedHandle = {
        agent: parkedAgent,
        async dispose(): Promise<void> {
          disposed.push('parked-8')
          await closeWriter()
        },
      }
      const backgroundHandles = new Map<string, unknown>([['parked-8', parkedHandle]])
      const disposeStop = registerWorkspaceSessionStop(host.ctx, {
        foreground: () => undefined,
        backgroundHandles: backgroundHandles as never,
        releaseMount: id => { released.push(id) },
      })
      const notices: string[] = []
      const metadata = makeMetadata(host.ctx, {
        boundId: 'bound-8',
        notify: text => { notices.push(text); return () => undefined },
        forgetAgentView: sessionHistory.forgetAgentViewSession,
      })
      await metadata.listSessions()
      sessionHistory.touchSession('parked-8')
      sessionHistory.writeResumeTarget('parked-8')
      const deleted = await metadata.deleteSession('parked-8')
      check('same-process parked handle is stopped and released before deletion succeeds',
        deleted === true && disposed.includes('parked-8') && released.includes('parked-8')
          && backgroundHandles.size === 0 && notices.length === 0,
        JSON.stringify({ deleted, disposed, released, keys: [...backgroundHandles.keys()], notices }))
      check('parked session is gone from storage and local traces',
        !(await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'parked-8')
          && metadata.cachedSessions()?.some(row => row.id === 'parked-8') === false
          && !('parked-8' in sessionHistory.readLastUsed())
          && sessionHistory.readResumeTarget() === undefined)
      disposeStop()
      await closeWriter()
    } finally {
      await host.close()
    }
  }

  // ── 1d. A deletion event invalidates an in-flight listing; waiting callers
  // must retry and keep the remaining sessions instead of resolving [].
  console.log('--- 1d. in-flight listing retry after deletion event ---')
  {
    const r1Root = join(sandbox, 'r1-sessions')
    mkdirSync(r1Root, { recursive: true })
    const header = (id: string) => ({ id, cwd: projectDir, createdAt: 1 })
    const headers = [header('r1-gone'), header('r1-keep-a'), header('r1-keep-b')]
    let firstStarted!: () => void
    const started = new Promise<void>(resolve => { firstStarted = resolve })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let listCalls = 0
    const source = {
      name: 'session-persistence-jsonl',
      config: { root: r1Root },
      identity: Symbol('r1-persistence'),
      list: async () => {
        listCalls += 1
        if (listCalls === 1) {
          firstStarted()
          await firstGate
        }
        return headers
      },
    }
    const listener: { handler?: (request: unknown) => void } = {}
    const ctx = {
      on(name: string, handler: (request: unknown) => void) {
        if (name === 'workspace/session-deleted') listener.handler = handler
        return () => { if (listener.handler === handler) listener.handler = undefined }
      },
      get: (name: string) => name === 'sessionPersistence' ? source : undefined,
    }
    const pushed: Array<readonly { readonly id: string }[]> = []
    const metadata = makeMetadata(ctx, {
      boundId: 'bound-r1',
      setPersistedSessions: rows => { pushed.push(rows) },
    })
    sessionHistory.touchSession('r1-gone')
    sessionHistory.touchAgentViewSession('r1-gone')
    sessionHistory.writeResumeTarget('r1-gone')
    const pendingListing = metadata.listSessions()
    await started
    listener.handler?.({ sessionIds: ['r1-gone'] })
    releaseFirst()
    const rows = await pendingListing
    const returnedIds = rows.map(row => row.id)
    check('mutation-invalidated listing retries and returns remaining sessions, never []',
      listCalls === 2 && !returnedIds.includes('r1-gone')
        && returnedIds.includes('r1-keep-a') && returnedIds.includes('r1-keep-b'),
      JSON.stringify({ listCalls, returnedIds }))
    const cachedIds = (metadata.cachedSessions() ?? []).map(row => row.id)
    const snapshotIds = (readListingSnapshot(source) ?? []).map(row => row.id)
    const pushedIds = (pushed.at(-1) ?? []).map(row => row.id)
    check('deletion event cleanup leaves cached, snapshot and UI-pushed rows without the deleted id',
      !cachedIds.includes('r1-gone') && cachedIds.includes('r1-keep-a') && cachedIds.includes('r1-keep-b')
        && !snapshotIds.includes('r1-gone') && snapshotIds.includes('r1-keep-a') && snapshotIds.includes('r1-keep-b')
        && !pushedIds.includes('r1-gone') && pushedIds.includes('r1-keep-a') && pushedIds.includes('r1-keep-b')
        && !('r1-gone' in sessionHistory.readLastUsed())
        && !('r1-gone' in sessionHistory.readAgentViewSessions())
        && sessionHistory.readResumeTarget() === undefined,
      JSON.stringify({ cachedIds, snapshotIds, pushedIds }))
  }
  {
    const fenceRoot = join(sandbox, 'r1-fence-sessions')
    mkdirSync(fenceRoot, { recursive: true })
    let firstStarted!: () => void
    const started = new Promise<void>(resolve => { firstStarted = resolve })
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    let listCalls = 0
    const source = {
      name: 'session-persistence-jsonl',
      config: { root: fenceRoot },
      identity: Symbol('r1-fence-persistence'),
      list: async () => {
        listCalls += 1
        firstStarted()
        await gate
        return [{ id: 'r1-fence', cwd: projectDir, createdAt: 1 }]
      },
    }
    let ownerAlive = true
    const metadata = makeMetadata({
      get: (name: string) => name === 'sessionPersistence' ? source : undefined,
    }, {
      boundId: 'bound-r1-fence',
      ownerCurrent: () => ownerAlive,
    })
    const pending = metadata.listSessions()
    await started
    ownerAlive = false
    release()
    const rows = await pending
    check('fence-lost in-flight listing still resolves [] without retrying',
      rows.length === 0 && listCalls === 1,
      JSON.stringify({ returnedIds: rows.map(row => row.id), listCalls }))
  }
  {
    // The final retry's invalidation bypass must end when that attempt
    // settles; otherwise late title recovery outlives a later deletion/rename.
    const summaryOf = (id: string, title = id) => ({
      id,
      backendId: 'fixture',
      kind: { kind: 'root' as const },
      title: { text: title, source: 'prompt' as const },
      cwd: projectDir,
      createdAt: 1,
      updatedAt: 2,
      bytes: undefined,
      hasPrompt: true,
      childCount: 0,
      agentPreset: undefined,
      model: undefined,
      label: undefined,
      branch: undefined,
    })
    const rowA = summaryOf('r3-a')
    const rowB = summaryOf('r3-b')
    const attempts: Array<{
      resolve: (rows: readonly ReturnType<typeof summaryOf>[]) => void
      enrich: (row: ReturnType<typeof summaryOf>) => void
      partial: (rows: readonly ReturnType<typeof summaryOf>[]) => void
      current: () => boolean
    }> = []
    const listing = createSessionListing({
      owner: { own: () => () => undefined },
      capture: () => () => true,
      retryInvalidated: true,
      read(current, onEnriched, onPartial) {
        let resolve!: (rows: readonly ReturnType<typeof summaryOf>[]) => void
        const promise = new Promise<readonly ReturnType<typeof summaryOf>[]>((done) => { resolve = done })
        attempts.push({
          resolve,
          enrich: row => onEnriched(row),
          partial: rows => onPartial(rows),
          current,
        })
        return promise
      },
    })
    const enrichedSeen: string[] = []
    const partialCounts: number[] = []
    const pending = listing.listSessions(
      row => { enrichedSeen.push(row.title.text) },
      rows => { partialCounts.push(rows.length) },
    )
    await settled(() => attempts.length === 1, { stepMs: 1 })
    listing.invalidate()
    attempts[0]!.resolve([rowA, rowB])
    await settled(() => attempts.length === 2, { stepMs: 1 })
    listing.invalidate()
    attempts[1]!.resolve([rowA, rowB])
    await settled(() => attempts.length === 3, { stepMs: 1 })
    const finalAttempt = attempts[2]!
    check('R3 listing reaches its final retry attempt after two mutations',
      attempts.length === 3 && finalAttempt.current() === true,
      JSON.stringify({ attempts: attempts.length }))
    finalAttempt.resolve([rowA, rowB])
    const settledRows = await pending
    finalAttempt.enrich(summaryOf('r3-a', 'Recovered title'))
    check('R3 settled attempt still allows normal late title recovery without new invalidation',
      settledRows.map(row => row.id).join(',') === 'r3-a,r3-b'
        && enrichedSeen.includes('Recovered title'),
      JSON.stringify({ ids: settledRows.map(row => row.id), enrichedSeen }))
    listing.invalidate()
    const enrichedBefore = enrichedSeen.length
    const partialsBefore = partialCounts.length
    const currentAfterPostSettleInvalidate = finalAttempt.current()
    finalAttempt.enrich(summaryOf('r3-a', 'Stale recovered title'))
    finalAttempt.partial([rowA])
    check('R3 post-settle invalidation fences the final attempt late enriched and partial callbacks',
      currentAfterPostSettleInvalidate === false
        && enrichedSeen.length === enrichedBefore
        && !enrichedSeen.includes('Stale recovered title')
        && partialCounts.length === partialsBefore,
      JSON.stringify({ currentAfterPostSettleInvalidate, enrichedSeen, partialCounts }))
  }
  {
    // Filtering deleted ids must happen inside listSummaries' pre-await
    // snapshot write, never by re-claiming the generation after await.
    const r4Root = join(sandbox, 'r4-sessions')
    mkdirSync(r4Root, { recursive: true })
    const header = (id: string) => ({ id, cwd: projectDir, createdAt: 1 })
    let firstStarted!: () => void
    const started = new Promise<void>(resolve => { firstStarted = resolve })
    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => { releaseFirst = resolve })
    let listCalls = 0
    const source = {
      name: 'session-persistence-jsonl',
      config: { root: r4Root },
      identity: Symbol('r4-persistence'),
      list: async () => {
        listCalls += 1
        if (listCalls === 1) {
          firstStarted()
          await firstGate
          return [header('r4-gone'), header('r4-b')]
        }
        return [header('r4-b'), header('r4-c')]
      },
    }
    const listener1: { handler?: (request: unknown) => void } = {}
    const channel1Ctx = {
      on(name: string, handler: (request: unknown) => void) {
        if (name === 'workspace/session-deleted') listener1.handler = handler
        return () => { if (listener1.handler === handler) listener1.handler = undefined }
      },
      get: (name: string) => name === 'sessionPersistence' ? source : undefined,
    }
    const channel1 = makeMetadata(channel1Ctx, { boundId: 'bound-r4-1' })
    listener1.handler?.({ sessionIds: ['r4-gone'] })
    const slowListing = channel1.listSessions()
    await started
    const channel2 = makeMetadata({
      get: (name: string) => name === 'sessionPersistence' ? source : undefined,
    }, { boundId: 'bound-r4-2' })
    const fastRows = await channel2.listSessions()
    const diskAfterFast = (readListingSnapshot(source) ?? []).map(row => row.id).sort()
    releaseFirst()
    const slowRows = await slowListing
    const finalDisk = (readListingSnapshot(source) ?? []).map(row => row.id).sort()
    check('R4 newer Channel snapshot survives an older listing that filters deleted ids',
      JSON.stringify(fastRows.map(row => row.id).sort()) === JSON.stringify(['r4-b', 'r4-c'])
        && JSON.stringify(diskAfterFast) === JSON.stringify(['r4-b', 'r4-c'])
        && JSON.stringify(slowRows.map(row => row.id).sort()) === JSON.stringify(['r4-b'])
        && JSON.stringify(finalDisk) === JSON.stringify(['r4-b', 'r4-c']),
      JSON.stringify({ fastIds: fastRows.map(row => row.id), diskAfterFast, slowIds: slowRows.map(row => row.id), finalDisk }))
  }

  // ── 2. Host deletion refusals: explicit notices, no local cleanup ─────────
  console.log('--- 2. host deletion refusals ---')
  {
    // WorkspaceSessionDeleteOriginError: a subagent whose creator still exists.
    const host = await createHost()
    try {
      await createStoredSession(host.persistence, 'bound-2')
      await createStoredSession(host.persistence, 'creator-2')
      await createStoredSession(host.persistence, 'child-2', { parentSession: SessionId('creator-2'), origin: 'subagent' })
      await host.mountRegistry()
      const notices: string[] = []
      const metadata = makeMetadata(host.ctx, {
        boundId: 'bound-2',
        notify: text => { notices.push(text); return () => undefined },
      })
      await metadata.listSessions()
      sessionHistory.touchSession('child-2')
      sessionHistory.writeResumeTarget('child-2')
      const result = await metadata.deleteSession('child-2')
      check('subagent root refusal returns false and names origin rule',
        result === false && notices.length === 1 && notices[0] === t('session-delete-origin'), JSON.stringify(notices))
      check('origin refusal keeps storage, cache, MRU and resume target',
        (await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'child-2')
          && metadata.cachedSessions()?.some(row => row.id === 'child-2') === true
          && 'child-2' in sessionHistory.readLastUsed()
          && sessionHistory.readResumeTarget() === 'child-2')
    } finally {
      await host.close()
    }

    // SessionAlreadyOwnedError: an active write handle keeps the session locked.
    const lockedHost = await createHost()
    try {
      await createStoredSession(lockedHost.persistence, 'bound-3')
      await createStoredSession(lockedHost.persistence, 'locked-3')
      await lockedHost.mountRegistry()
      const notices: string[] = []
      const metadata = makeMetadata(lockedHost.ctx, {
        boundId: 'bound-3',
        notify: text => { notices.push(text); return () => undefined },
      })
      await metadata.listSessions()
      sessionHistory.touchSession('locked-3')
      sessionHistory.writeResumeTarget('locked-3')
      const writer = await lockedHost.persistence.open(SessionId('locked-3'), 'write')
      try {
        const result = await metadata.deleteSession('locked-3')
        check('live write-holder refusal returns false with owned notice',
          result === false && notices.length === 1 && notices[0] === t('session-delete-owned'), JSON.stringify(notices))
        check('owned refusal keeps storage, cache, MRU and resume target',
          (await lockedHost.persistence.list()).some(snapshot => String(snapshot.header.id) === 'locked-3')
            && metadata.cachedSessions()?.some(row => row.id === 'locked-3') === true
            && 'locked-3' in sessionHistory.readLastUsed()
            && sessionHistory.readResumeTarget() === 'locked-3')
      } finally {
        await writer.close()
      }
    } finally {
      await lockedHost.close()
    }

    // WorkspaceSessionReleaseTimeoutError: a stop listener outlives the wait.
    const slowHost = await createHost({ deleteReleaseTimeoutMs: 80 })
    try {
      await createStoredSession(slowHost.persistence, 'bound-4')
      await createStoredSession(slowHost.persistence, 'slow-4')
      await createStoredSession(slowHost.persistence, 'slow-4-callback')
      await slowHost.mountRegistry()
      const slow = slowHost.ctx.on('workspace/session-stop' as never, (() => new Promise<void>(resolve => {
        const timer = setTimeout(resolve, 250)
        timer.unref?.()
      })) as never)
      try {
        const notices: string[] = []
        const metadata = makeMetadata(slowHost.ctx, {
          boundId: 'bound-4',
          notify: text => { notices.push(text); return () => undefined },
        })
        await metadata.listSessions()
        sessionHistory.touchSession('slow-4')
        sessionHistory.writeResumeTarget('slow-4')
        const result = await metadata.deleteSession('slow-4')
        check('release timeout returns false with timeout notice',
          result === false && notices.length === 1 && notices[0] === t('session-delete-release-timeout'), JSON.stringify(notices))
        check('timeout keeps storage, cache, MRU and resume target',
          (await slowHost.persistence.list()).some(snapshot => String(snapshot.header.id) === 'slow-4')
            && metadata.cachedSessions()?.some(row => row.id === 'slow-4') === true
            && 'slow-4' in sessionHistory.readLastUsed()
            && sessionHistory.readResumeTarget() === 'slow-4')
        const callbackErrors: string[] = []
        const noticesBeforeCallback = notices.length
        const callbackResult = await metadata.deleteSession('slow-4-callback', {
          onError: message => { callbackErrors.push(message) },
        })
        check('release timeout with onError reports the mapped reason and skips the duplicate notice',
          callbackResult === false
            && callbackErrors.length === 1
            && callbackErrors[0] === t('session-delete-release-timeout')
            && notices.length === noticesBeforeCallback,
          JSON.stringify({ callbackResult, callbackErrors, notices }))
      } finally {
        await slow()
      }
    } finally {
      await slowHost.close()
    }

    // Unknown session + unsupported storage classification.
    const unknownHost = await createHost()
    try {
      await createStoredSession(unknownHost.persistence, 'bound-5')
      await unknownHost.mountRegistry()
      const notices: string[] = []
      const metadata = makeMetadata(unknownHost.ctx, {
        boundId: 'bound-5',
        notify: text => { notices.push(text); return () => undefined },
      })
      const result = await metadata.deleteSession('missing-5')
      check('unknown session returns false with unknown notice',
        result === false && notices.length === 1 && notices[0] === t('session-delete-unknown'), JSON.stringify(notices))
    } finally {
      await unknownHost.close()
    }
    {
      const notices: string[] = []
      const unsupportedCtx = {
        get: (name: string) => name === 'workspaceRegistry'
          ? { deleteSession: async () => { throw new WorkspaceSessionDeleteUnsupportedError(SessionId('u-1')) } }
          : undefined,
      }
      const metadata = makeMetadata(unsupportedCtx, {
        boundId: 'bound-u',
        notify: text => { notices.push(text); return () => undefined },
      })
      const result = await metadata.deleteSession('u-1')
      check('unsupported storage returns false with unsupported notice',
        result === false && notices.length === 1 && notices[0] === t('session-delete-unsupported'), JSON.stringify(notices))
    }
    {
      const notices: string[] = []
      const genericCtx = {
        get: (name: string) => name === 'workspaceRegistry'
          ? { deleteSession: async () => { throw new Error('storage offline') } }
          : undefined,
      }
      const metadata = makeMetadata(genericCtx, {
        boundId: 'bound-generic',
        notify: text => { notices.push(text); return () => undefined },
      })
      const callbackErrors: string[] = []
      const result = await metadata.deleteSession('generic-1', {
        onError: message => { callbackErrors.push(message) },
      })
      check('generic host failure with onError reports the mapped error and emits no notice',
        result === false
          && callbackErrors.length === 1
          && callbackErrors[0] === t('session-delete-failed', { err: 'storage offline' })
          && notices.length === 0,
        JSON.stringify({ result, callbackErrors, notices }))
    }
  }

  // ── 2b. Channel owner disposal fences late async deletion callbacks ──────
  console.log('--- 2b. owner disposal fences late deletion callbacks ---')
  {
    // Failure after the owner unloads: the channel must not notify into its
    // destroyed state.
    const notices: string[] = []
    let ownerAlive = true
    let rejectDelete!: (error: unknown) => void
    const pendingFailure = new Promise<readonly unknown[]>((_resolve, reject) => { rejectDelete = reject })
    const failing = makeMetadata({
      get: (name: string) => name === 'workspaceRegistry'
        ? { deleteSession: () => pendingFailure }
        : undefined,
    }, {
      boundId: 'bound-owner-a',
      ownerCurrent: () => ownerAlive,
      notify: text => { notices.push(text); return () => undefined },
    })
    const failedDeletion = failing.deleteSession('late-failure')
    ownerAlive = false
    rejectDelete(new Error('registry failed after owner unloaded'))
    const failedResult = await failedDeletion
    check('owner unload during deleteSession await suppresses the failure notice',
      failedResult === false && notices.length === 0, JSON.stringify({ failedResult, notices }))

    // Success after the owner unloads: local disk/MRU/agent-view-ledger cleanup
    // still runs, but the dead Channel's in-memory/notify callback is skipped.
    const forgetCalls: string[] = []
    let successOwnerAlive = true
    let resolveDelete!: (ids: readonly unknown[]) => void
    const pendingSuccess = new Promise<readonly unknown[]>((resolve) => { resolveDelete = resolve })
    sessionHistory.touchSession('late-success')
    sessionHistory.touchAgentViewSession('late-success')
    const succeeding = makeMetadata({
      get: (name: string) => name === 'workspaceRegistry'
        ? { deleteSession: () => pendingSuccess }
        : undefined,
    }, {
      boundId: 'bound-owner-b',
      ownerCurrent: () => successOwnerAlive,
      forgetAgentView: id => { forgetCalls.push(id) },
    })
    const successfulDeletion = succeeding.deleteSession('late-success')
    successOwnerAlive = false
    resolveDelete(['late-success'])
    const successResult = await successfulDeletion
    check('owner unload during successful deleteSession still clears local MRU and the agent-view disk ledger but skips the dead channel callback',
      successResult === true && forgetCalls.length === 0
        && !('late-success' in sessionHistory.readLastUsed())
        && !('late-success' in sessionHistory.readAgentViewSessions()),
      JSON.stringify({ successResult, forgetCalls, lastUsed: sessionHistory.readLastUsed(), agentView: sessionHistory.readAgentViewSessions() }))

    // A late workspace/session-deleted dispatch is ignored once the owner is
    // gone; a live owner still receives the same event.
    const listener: { handler?: (request: unknown) => void } = {}
    const eventCtx = {
      on(name: string, handler: (request: unknown) => void) {
        if (name === 'workspace/session-deleted') listener.handler = handler
        return () => { listener.handler = undefined }
      },
      get: () => undefined,
    }
    const lateForgetCalls: string[] = []
    let eventOwnerAlive = true
    makeMetadata(eventCtx, {
      boundId: 'bound-owner-c',
      ownerCurrent: () => eventOwnerAlive,
      forgetAgentView: id => { lateForgetCalls.push(id) },
    })
    sessionHistory.touchSession('late-event')
    eventOwnerAlive = false
    listener.handler?.({ sessionIds: ['late-event'] })
    check('workspace/session-deleted after owner unload is ignored',
      listener.handler !== undefined && lateForgetCalls.length === 0
        && 'late-event' in sessionHistory.readLastUsed(),
      JSON.stringify({ forgetCalls: lateForgetCalls, lastUsed: sessionHistory.readLastUsed() }))

    // A late cleanup from an unloaded Channel filters the shared disk snapshot
    // instead of writing its stale private lastListing over a newer Channel's
    // snapshot (which would erase sessions created meanwhile).
    const sharedHost = await createHost()
    try {
      await createStoredSession(sharedHost.persistence, 'r2-a')
      await createStoredSession(sharedHost.persistence, 'r2-b')
      let resolveHostDelete!: (ids: readonly unknown[]) => void
      const pendingHostDelete = new Promise<readonly unknown[]>((resolve) => { resolveHostDelete = resolve })
      let owner1Alive = true
      const channel1Ctx = {
        on: () => () => undefined,
        get: (name: string) => name === 'workspaceRegistry'
          ? { deleteSession: () => pendingHostDelete }
          : sharedHost.ctx.get(name),
      }
      const forgetCalls1: string[] = []
      const channel1 = makeMetadata(channel1Ctx, {
        boundId: 'bound-r2-1',
        ownerCurrent: () => owner1Alive,
        forgetAgentView: id => { forgetCalls1.push(id) },
      })
      const first = await channel1.listSessions()
      check('R2 fixture Channel 1 lists its stored sessions',
        JSON.stringify(first.map(row => row.id).sort()) === JSON.stringify(['r2-a', 'r2-b'])
          && JSON.stringify((readListingSnapshot(sharedHost.persistence) ?? []).map(row => row.id).sort()) === JSON.stringify(['r2-a', 'r2-b']),
        JSON.stringify({ first: first.map(row => row.id), disk: readListingSnapshot(sharedHost.persistence)?.map(row => row.id) }))
      await createStoredSession(sharedHost.persistence, 'r2-c')
      const lateDelete = channel1.deleteSession('r2-a')
      owner1Alive = false

      const listener2: { handler?: (request: unknown) => void } = {}
      const channel2Ctx = {
        on(name: string, handler: (request: unknown) => void) {
          if (name === 'workspace/session-deleted') listener2.handler = handler
          return () => { if (listener2.handler === handler) listener2.handler = undefined }
        },
        get: (name: string) => sharedHost.ctx.get(name),
      }
      const channel2 = makeMetadata(channel2Ctx, { boundId: 'bound-r2-2' })
      const second = await channel2.listSessions()
      const secondIds = second.map(row => row.id).sort()
      check('R2 Channel 2 lists the newer shared store including the new session',
        JSON.stringify(secondIds) === JSON.stringify(['r2-a', 'r2-b', 'r2-c'])
          && JSON.stringify((readListingSnapshot(sharedHost.persistence) ?? []).map(row => row.id).sort()) === JSON.stringify(secondIds),
        JSON.stringify({ secondIds, disk: readListingSnapshot(sharedHost.persistence)?.map(row => row.id) }))
      listener2.handler?.({ sessionIds: ['r2-a'] })
      check('R2 host deletion event cleans the shared snapshot to the remaining rows',
        JSON.stringify((readListingSnapshot(sharedHost.persistence) ?? []).map(row => row.id).sort()) === JSON.stringify(['r2-b', 'r2-c'])
          && JSON.stringify((channel2.cachedSessions() ?? []).map(row => row.id).sort()) === JSON.stringify(['r2-b', 'r2-c']),
        JSON.stringify({ disk: readListingSnapshot(sharedHost.persistence)?.map(row => row.id), cached: channel2.cachedSessions()?.map(row => row.id) }))
      sessionHistory.touchSession('r2-a')
      sessionHistory.touchAgentViewSession('r2-a')
      sessionHistory.writeResumeTarget('r2-a')
      resolveHostDelete(['r2-a'])
      const lateResult = await lateDelete
      const finalSnapshotIds = (readListingSnapshot(sharedHost.persistence) ?? []).map(row => row.id).sort()
      check('R2 unloaded Channel late cleanup preserves the newer snapshot without erasing new rows',
        lateResult === true
          && JSON.stringify(finalSnapshotIds) === JSON.stringify(['r2-b', 'r2-c'])
          && !finalSnapshotIds.includes('r2-a')
          && JSON.stringify((channel2.cachedSessions() ?? []).map(row => row.id).sort()) === JSON.stringify(['r2-b', 'r2-c']),
        JSON.stringify({ lateResult, finalSnapshotIds, cached2: channel2.cachedSessions()?.map(row => row.id) }))
      check('R2 unloaded Channel late cleanup still clears local MRU, agent-view ledger and resume target without dead callbacks',
        !('r2-a' in sessionHistory.readLastUsed())
          && !('r2-a' in sessionHistory.readAgentViewSessions())
          && sessionHistory.readResumeTarget() === undefined
          && forgetCalls1.length === 0,
        JSON.stringify({ lastUsed: sessionHistory.readLastUsed(), agentView: sessionHistory.readAgentViewSessions(), resumeTarget: sessionHistory.readResumeTarget(), forgetCalls1 }))
    } finally {
      await sharedHost.close()
    }
  }

  // ── 3. workspace/session-stop release ─────────────────────────────────────
  console.log('--- 3. workspace/session-stop handle release ---')
  {
    check('payload parser accepts new and legacy shapes',
      JSON.stringify(workspaceSessionStopIds({ sessionIds: ['a', 'b'] })) === JSON.stringify(['a', 'b'])
        && JSON.stringify(workspaceSessionStopIds({ sessionId: 'old-1' })) === JSON.stringify(['old-1'])
        && JSON.stringify(workspaceSessionStopIds({ sessionIds: ['a', '', 7] })) === JSON.stringify(['a'])
        && workspaceSessionStopIds(null).length === 0 && workspaceSessionStopIds({}).length === 0)

    const fgAgent = fakeAgent('fg-1')
    const bgAgent = fakeAgent('bg-1')
    const otherAgent = fakeAgent('other-1')
    const rosterAgent = fakeAgent('roster-1')
    const disposed: string[] = []
    const released: string[] = []
    const warnings: string[] = []
    const fgHandle = fakeHandle(fgAgent, disposed)
    const bgHandle = fakeHandle(bgAgent, disposed)
    const otherHandle = fakeHandle(otherAgent, disposed)
    const backgroundHandles = new Map<string, unknown>([
      ['bg-1', bgHandle],
      ['other-1', otherHandle],
    ])
    await handleWorkspaceSessionStop(
      { sessionIds: ['fg-1', 'bg-1', 'roster-1'] },
      {
        foreground: () => ({ sessionId: 'fg-1', agentId: 'fg-1', agent: fgAgent as never, handle: fgHandle as never }),
        backgroundHandles: backgroundHandles as never,
        agentOf: id => (id === 'roster-1' ? rosterAgent as never : id === 'other-1' ? otherAgent as never : undefined),
        releaseMount: id => { released.push(id) },
        warn: message => { warnings.push(message) },
      },
    )
    check('new {sessionIds} payload cancels and disposes foreground + background targets',
      fgAgent.canceled.length === 1 && bgAgent.canceled.length === 1
        && disposed.includes('fg-1') && disposed.includes('bg-1'),
      JSON.stringify({ fg: fgAgent.canceled, bg: bgAgent.canceled, disposed }))
    check('unrelated parked handle stays untouched and in the ledger',
      otherAgent.canceled.length === 0 && otherHandle.calls === 0
        && backgroundHandles.has('other-1') && !backgroundHandles.has('bg-1'),
      JSON.stringify({ canceled: otherAgent.canceled, calls: otherHandle.calls, keys: [...backgroundHandles.keys()] }))
    check('roster-only target (no owned handle) is cancelled but not disposed/mounted-released',
      rosterAgent.canceled.length === 1 && !disposed.includes('roster-1') && !released.includes('roster-1'),
      JSON.stringify({ canceled: rosterAgent.canceled, disposed, released }))
    check('only released sessions give back mount claims', JSON.stringify(released.slice().sort()) === JSON.stringify(['bg-1', 'fg-1']), JSON.stringify(released))
    check('successful release emits no warnings', warnings.length === 0, JSON.stringify(warnings))

    // Legacy { sessionId } payload releases one parked handle.
    const oldAgent = fakeAgent('old-1')
    const oldDisposed: string[] = []
    const oldHandle = fakeHandle(oldAgent, oldDisposed)
    const oldMap = new Map<string, unknown>([['old-1', oldHandle], ['keep-1', fakeHandle(fakeAgent('keep-1'), [])]])
    await handleWorkspaceSessionStop(
      { sessionId: 'old-1' },
      {
        foreground: () => undefined,
        backgroundHandles: oldMap as never,
        releaseMount: () => undefined,
      },
    )
    check('legacy {sessionId} payload cancels and disposes the parked handle',
      oldAgent.canceled.length === 1 && oldDisposed.includes('old-1') && !oldMap.has('old-1') && oldMap.has('keep-1'),
      JSON.stringify({ canceled: oldAgent.canceled, disposed: oldDisposed, keys: [...oldMap.keys()] }))

    // Disposal failure keeps the claim, warns, and restores the unclosed
    // background handle so a retry can close it and release the claim.
    const failAgent = fakeAgent('fail-1')
    const failDisposed: string[] = []
    const failReleased: string[] = []
    const failWarnings: string[] = []
    let failAttempts = 0
    const retryHandle = {
      agent: failAgent,
      async dispose(): Promise<void> {
        failAttempts += 1
        failDisposed.push('fail-1')
        if (failAttempts === 1) throw new Error('close exploded')
      },
    }
    const failHandles = new Map<string, unknown>([['fail-1', retryHandle]])
    const failHoldings = {
      foreground: () => undefined,
      backgroundHandles: failHandles as never,
      releaseMount: (id: string) => { failReleased.push(id) },
      warn: (message: string) => { failWarnings.push(message) },
    }
    await handleWorkspaceSessionStop({ sessionIds: ['fail-1'] }, failHoldings)
    check('disposal failure warns, keeps the claim and restores the parked handle',
      failWarnings.length === 1 && failWarnings[0]!.includes('close exploded')
        && failReleased.length === 0 && failHandles.get('fail-1') === retryHandle,
      JSON.stringify({ failWarnings, failReleased, keys: [...failHandles.keys()] }))
    await handleWorkspaceSessionStop({ sessionIds: ['fail-1'] }, failHoldings)
    check('retrying the failed stop disposes the restored handle, clears the ledger and releases the claim',
      failAttempts === 2 && failDisposed.length === 2 && failHandles.size === 0
        && JSON.stringify(failReleased) === JSON.stringify(['fail-1']) && failWarnings.length === 1,
      JSON.stringify({ failAttempts, failDisposed, failWarnings, failReleased, keys: [...failHandles.keys()] }))

    // Registration wires the listener under the host event name and disposes it.
    const registered: { name?: string; listener?: (request: unknown) => Promise<void>; disposed?: boolean } = {}
    const fakeCtx = {
      on(name: string, listener: (request: unknown) => Promise<void>) {
        registered.name = name
        registered.listener = listener
        return () => { registered.disposed = true }
      },
    }
    const regAgent = fakeAgent('reg-1')
    const regDisposed: string[] = []
    const dispose = registerWorkspaceSessionStop(fakeCtx as never, {
      foreground: () => ({ sessionId: 'reg-1', agentId: 'reg-1', agent: regAgent as never, handle: fakeHandle(regAgent, regDisposed) as never }),
      backgroundHandles: new Map() as never,
      releaseMount: () => undefined,
    })
    await registered.listener?.({ sessionIds: ['reg-1'] })
    check('registerWorkspaceSessionStop registers workspace/session-stop and releases targets',
      registered.name === 'workspace/session-stop' && regDisposed.includes('reg-1'))
    dispose()
    check('registerWorkspaceSessionStop returns the listener disposer', registered.disposed === true)

    // Default mount release touches only the released target and preserves a
    // live foreign owner record in the cross-process ledger.
    {
      const foreignPid = process.ppid
      writeMountLedger([{ pid: foreignPid, startedAt: Date.now(), sessionIds: ['foreign-keep'] }])
      sessionMounts.publishMounts(['own-drop', 'own-keep'])
      const dropAgent = fakeAgent('own-drop')
      const dropDisposed: string[] = []
      await handleWorkspaceSessionStop(
        { sessionIds: ['own-drop'] },
        {
          foreground: () => undefined,
          backgroundHandles: new Map([['own-drop', fakeHandle(dropAgent, dropDisposed)]]) as never,
        },
      )
      const own = [...(sessionMounts.ownMounts() as readonly string[])].sort()
      const foreignStill = (sessionMounts.readMountLedger() as readonly { pid: number; sessionIds: readonly string[] }[])
        .some(owner => owner.pid === foreignPid && owner.sessionIds.includes('foreign-keep'))
      check('default releaseMount drops only the released session and keeps unrelated own claims',
        JSON.stringify(own) === JSON.stringify(['own-keep']) && dropDisposed.includes('own-drop') && dropAgent.canceled.length === 1,
        JSON.stringify({ own, dropDisposed, canceled: dropAgent.canceled }))
      check('default releaseMount preserves live foreign owner records', foreignStill, JSON.stringify(sessionMounts.readMountLedger()))
      sessionMounts.clearOwnMounts()
    }

    // Real Channel foreground binding: the registered extension listener closes
    // the owned foreground handle when the host dispatches the event.
    const channelHost = await createHost()
    try {
      const channelDisposed: string[] = []
      const channelAgent = {
        id: 'chan-1',
        status: 'running',
        options: {},
        session: { id: 'chan-1', seq: 0, events: [], header: { cwd: projectDir } },
        ctx: { on: () => () => undefined },
        followup() {},
        steer() {},
        cancel() { channelAgent.status = 'idle' },
        inbox: { remove: () => true },
        whenIdle: () => Promise.resolve(),
      }
      const channelHandle = {
        agent: channelAgent,
        async dispose() {
          channelDisposed.push('chan-1')
          channelHost.ctx.emit('agent/disposed' as never, { agent: channelAgent } as never)
        },
      }
      const channel = createChannel(channelHost.ctx, channelAgent as never, {
        handle: channelHandle as never,
        model: 'm', provider: 'p', cwd: projectDir, activity: false, initialHistory: [],
      })
      try {
        await channelHost.ctx.parallel('workspace/session-stop' as never, { sessionIds: ['chan-1'] } as never)
        check('real Channel listener releases the bound foreground handle',
          channelDisposed.includes('chan-1') && channel.status === 'disposed',
          JSON.stringify({ channelDisposed, status: channel.status }))
      } finally {
        channel.releaseContributions()
      }
    } finally {
      await channelHost.close()
    }
  }

  // ── 4. Old host fallback (deleteSessionLog) ───────────────────────────────
  console.log('--- 4. old host local log fallback ---')
  {
    const legacyRoot = join(sandbox, 'legacy-sessions')
    mkdirSync(legacyRoot, { recursive: true })
    const previousRoot = process.env.DSH_TUI_SESSION_ROOT
    process.env.DSH_TUI_SESSION_ROOT = legacyRoot
    const host = await createHost({ persistenceRoot: legacyRoot })
    try {
      await createStoredSession(host.persistence, 'legacy-1')
      await createStoredSession(host.persistence, 'legacy-2')
      const notices: string[] = []
      const forgetCalls: string[] = []
      for (const registryValue of [undefined, {}]) {
        const oldCtx = {
          get: (name: string) => name === 'sessionPersistence' ? host.persistence
            : name === 'workspaceRegistry' ? registryValue : undefined,
        }
        const metadata = makeMetadata(oldCtx, {
          boundId: 'bound-old',
          notify: text => { notices.push(text); return () => undefined },
          forgetAgentView: id => { forgetCalls.push(id); sessionHistory.forgetAgentViewSession(id) },
        })
        await metadata.listSessions()
        if (registryValue === undefined) {
          sessionHistory.touchSession('legacy-1')
          sessionHistory.writeResumeTarget('legacy-1')
          const deleted = await metadata.deleteSession('legacy-1')
          check('old host (no workspaceRegistry) deletes through deleteSessionLog and cleans local state',
            deleted === true && !(await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'legacy-1')
              && metadata.cachedSessions()?.some(row => row.id === 'legacy-1') === false
              && !('legacy-1' in sessionHistory.readLastUsed())
              && sessionHistory.readResumeTarget() === undefined
              && forgetCalls.includes('legacy-1'),
            JSON.stringify({ deleted, notices, forgetCalls }))
        } else {
          sessionHistory.touchSession('legacy-2')
          sessionHistory.writeResumeTarget('legacy-2')
          const deleted = await metadata.deleteSession('legacy-2')
          check('registry without deleteSession also falls back to deleteSessionLog',
            deleted === true && !(await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'legacy-2')
              && !('legacy-2' in sessionHistory.readLastUsed())
              && sessionHistory.readResumeTarget() === undefined,
            JSON.stringify({ deleted, notices, forgetCalls }))
        }
      }
      const missing = await makeMetadata({
        get: (name: string) => name === 'sessionPersistence' ? host.persistence : undefined,
      }, { boundId: 'bound-old' }).deleteSession('legacy-missing')
      check('old host missing log returns false', missing === false)
    } finally {
      process.env.DSH_TUI_SESSION_ROOT = previousRoot
      await host.close()
    }
  }

  // ── 5. Cross-process occupancy boundary ───────────────────────────────────
  console.log('--- 5. cross-process occupancy boundary ---')
  {
    const foreign = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' })
    const foreignPid = foreign.pid
    const host = await createHost()
    try {
      await createStoredSession(host.persistence, 'bound-6')
      await createStoredSession(host.persistence, 'foreign-1')
      await createStoredSession(host.persistence, 'other-6')
      await host.mountRegistry()
      const notices: string[] = []
      const metadata = makeMetadata(host.ctx, {
        boundId: 'bound-6',
        notify: text => { notices.push(text); return () => undefined },
        forgetAgentView: sessionHistory.forgetAgentViewSession,
      })
      await metadata.listSessions()
      sessionHistory.touchSession('foreign-1')
      sessionHistory.writeResumeTarget('foreign-1')
      writeMountLedger([{ pid: foreignPid!, startedAt: Date.now(), sessionIds: ['foreign-1'] }])
      const blocked = await metadata.deleteSession('foreign-1')
      check('foreign TUI occupancy refuses deletion before touching host state',
        blocked === false && notices.length === 1 && notices[0] === t('session-delete-occupied', { pid: foreignPid! }),
        JSON.stringify({ blocked, notices }))
      const occupiedErrors: string[] = []
      const occupiedBlocked = await metadata.deleteSession('foreign-1', {
        onError: message => { occupiedErrors.push(message) },
      })
      check('occupied refusal with onError reports through the callback without a duplicate notice',
        occupiedBlocked === false
          && occupiedErrors.length === 1
          && occupiedErrors[0] === t('session-delete-occupied', { pid: foreignPid! })
          && notices.length === 1,
        JSON.stringify({ occupiedBlocked, occupiedErrors, notices }))
      check('foreign refusal leaves storage, cache, MRU, resume target and foreign claim intact',
        (await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'foreign-1')
          && metadata.cachedSessions()?.some(row => row.id === 'foreign-1') === true
          && 'foreign-1' in sessionHistory.readLastUsed()
          && sessionHistory.readResumeTarget() === 'foreign-1'
          && (sessionMounts.readMountLedger() as readonly { pid: number }[]).some(owner => owner.pid === foreignPid))
      check('foreign refusal emits no mutation of this process mount claims', (sessionMounts.ownMounts() as readonly string[]).length === 0)

      // Once the foreign terminal is gone, deleting an unoccupied session does
      // not collide with an unrelated foreign claim still present in the ledger.
      foreign.kill()
      await new Promise(resolve => foreign.once('exit', resolve))
      writeMountLedger([{ pid: 999_999_999, startedAt: Date.now(), sessionIds: ['unrelated-foreign'] }])
      const deleted = await metadata.deleteSession('foreign-1')
      check('unoccupied session deletes after foreign owner exits',
        deleted === true && !(await host.persistence.list()).some(snapshot => String(snapshot.header.id) === 'foreign-1')
          && metadata.cachedSessions()?.some(row => row.id === 'foreign-1') === false
          && sessionHistory.readResumeTarget() === undefined,
        JSON.stringify({ deleted, notices }))
    } finally {
      try { foreign.kill() } catch { /* already gone */ }
      await host.close()
    }
  }

  console.log(`\n${checks - failures}/${checks} checks passed`)
  if (failures > 0) process.exitCode = 1
} finally {
  try { sessionMounts.clearOwnMounts() } catch { /* teardown */ }
  rmSync(sandbox, { recursive: true, force: true })
}
